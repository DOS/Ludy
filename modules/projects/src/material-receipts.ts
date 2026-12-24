// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 1 (#12551): Project Site Material Delivery Receipts,
// BOQ Consumption Variance, and Human-Approved Expense Handoff.
// One write path via Runtime.execute() with canonical lock ordering
// (project -> project_budget_line / project_site_log -> project_material_receipt -> project_expense),
// strict manager-only reads and writes (assertCanManage + project_owner_write_allowed RLS),
// decimal.js financial math, optimistic concurrency, and zero double-counting.
import { sql } from 'kysely';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX,
  PROJECT_MATERIAL_RECEIPT_LIST_LIMIT_MAX,
  PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX,
  auditValue,
  tableWrite,
  zProjectMaterialReceiptCreateInput,
  zProjectMaterialReceiptDecideInput,
  zProjectMaterialReceiptDeleteInput,
  zProjectMaterialReceiptGetInput,
  zProjectMaterialReceiptListInput,
  zProjectMaterialReceiptSummaryInput,
  zProjectMaterialReceiptUpdateInput,
  type ProjectBudgetCurrency,
  type ProjectMarginSummary,
  type ProjectMaterialReceiptBoqVarianceItem,
  type ProjectMaterialReceiptBudgetLineBrief,
  type ProjectMaterialReceiptCurrencyContract,
  type ProjectMaterialReceiptDecideResult,
  type ProjectMaterialReceiptDeleteResult,
  type ProjectMaterialReceiptDetail,
  type ProjectMaterialReceiptItem,
  type ProjectMaterialReceiptListResult,
  type ProjectMaterialReceiptMutateResult,
  type ProjectMaterialReceiptSiteLogBrief,
  type ProjectMaterialReceiptStatusContract,
  type ProjectMaterialReceiptSummary,
  type ProjectMaterialReceiptSummaryResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { loadExpenseProject, toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  loadProject,
  memberProfilesMap,
  syncProjectCostAlertState,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_MATERIAL_RECEIPT = TABLES.ludy_projects.project_material_receipt;

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const QUANTITY_MAX_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_QUANTITY_MAX);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_MATERIAL_RECEIPT_AMOUNT_MAX);

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function currencyScale(currency: ProjectMaterialReceiptCurrencyContract): number {
  return currency === 'VND' ? 0 : 2;
}

function formatMoney2(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? '0.00' : rounded.toFixed(2);
}

function formatQuantity4(value: InstanceType<typeof Decimal>): string {
  const rounded = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return rounded.toFixed(4);
}

function escapeIlike(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function resolveProjectMaterialReceiptCurrency(
  projectCurrency: ProjectBudgetCurrency,
  requestedCurrency?: ProjectMaterialReceiptCurrencyContract | undefined,
): ProjectMaterialReceiptCurrencyContract {
  if (projectCurrency !== 'VND' && projectCurrency !== 'USD') {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_CURRENCY_MISMATCH',
      422,
      'Phiếu nhập vật tư công trường chỉ hỗ trợ tiền tệ dự án là VND hoặc USD',
    );
  }
  const effective = requestedCurrency ?? projectCurrency;
  if (effective !== projectCurrency) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ của phiếu nhập vật tư phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return effective;
}

function nextReceiptUpdatedAt(now: Date, previous: Date | string): Date {
  const prevMs = new Date(toIso(previous)).getTime();
  return new Date(Math.max(now.getTime(), prevMs + 1));
}

function parseQuantity(raw: string): InstanceType<typeof Decimal> {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_QUANTITY',
      422,
      'Số lượng vật tư không hợp lệ',
    );
  }
  if (!parsed.isFinite()) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_QUANTITY',
      422,
      'Số lượng vật tư vượt quá giới hạn cho phép',
    );
  }
  const rounded = parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  if (rounded.lessThanOrEqualTo(ZERO) || rounded.greaterThan(QUANTITY_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_QUANTITY',
      422,
      'Số lượng vật tư phải lớn hơn 0 và nằm trong giới hạn cho phép',
    );
  }
  return rounded;
}

function parseUnitCost(
  raw: string,
  currency: ProjectMaterialReceiptCurrencyContract,
): InstanceType<typeof Decimal> {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(raw);
  } catch {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_AMOUNT',
      422,
      'Đơn giá vật tư không hợp lệ',
    );
  }
  if (!parsed.isFinite()) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_AMOUNT',
      422,
      'Đơn giá vật tư vượt quá giới hạn cho phép',
    );
  }
  const rounded = parsed.toDecimalPlaces(currencyScale(currency), Decimal.ROUND_HALF_UP);
  if (rounded.isNegative() || rounded.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_AMOUNT',
      422,
      'Đơn giá vật tư không được âm và phải nằm trong giới hạn cho phép',
    );
  }
  return rounded;
}

export function computeMaterialReceiptAmounts(params: {
  quantity: string;
  unitCost: string;
  currency: ProjectMaterialReceiptCurrencyContract;
}): {
  quantityDec: InstanceType<typeof Decimal>;
  unitCostDec: InstanceType<typeof Decimal>;
  totalAmountDec: InstanceType<typeof Decimal>;
  quantity: string;
  unitCost: string;
  totalAmount: string;
} {
  const quantityDec = parseQuantity(params.quantity);
  const unitCostDec = parseUnitCost(params.unitCost, params.currency);
  const scale = currencyScale(params.currency);
  const totalAmountDec = quantityDec.mul(unitCostDec).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  if (!totalAmountDec.isFinite() || totalAmountDec.isNegative() || totalAmountDec.greaterThan(AMOUNT_MAX_DEC)) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_INVALID_AMOUNT',
      422,
      'Thành tiền phiếu nhập vật tư vượt quá giới hạn cho phép',
    );
  }
  return {
    quantityDec,
    unitCostDec,
    totalAmountDec,
    quantity: formatQuantity4(quantityDec),
    unitCost: formatMoney2(unitCostDec),
    totalAmount: formatMoney2(totalAmountDec),
  };
}

function assertExpectedUpdatedAt(actual: Date | string, expected: string): void {
  const actualMs = new Date(toIso(actual)).getTime();
  const expectedMs = new Date(expected).getTime();
  if (Number.isNaN(expectedMs) || actualMs !== expectedMs) {
    throw new DomainError(
      'PROJECT_MATERIAL_RECEIPT_STALE',
      409,
      'Phiếu nhập vật tư đã được cập nhật bởi thao tác khác; vui lòng tải lại trước khi lưu',
    );
  }
}

async function assertSiteLogBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  siteLogId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_site_log')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', siteLogId)
    .forShare()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError(
      'PROJECT_SITE_LOG_NOT_FOUND',
      404,
      'Không tìm thấy nhật ký công trường này trong dự án',
    );
  }
}

interface RawMaterialReceiptRow {
  id: string;
  project_id: string;
  budget_line_id: string | null;
  site_log_id: string | null;
  expense_id: string | null;
  receipt_number: string;
  material_name: string;
  unit: string;
  quantity: string;
  unit_cost: string;
  total_amount: string;
  currency: ProjectMaterialReceiptCurrencyContract;
  supplier_name: string;
  supplier_contact: string;
  delivery_date: Date | string;
  status: ProjectMaterialReceiptStatusContract;
  notes: string;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const RECEIPT_SELECT_COLS = [
  'id',
  'project_id',
  'budget_line_id',
  'site_log_id',
  'expense_id',
  'receipt_number',
  'material_name',
  'unit',
  'quantity',
  'unit_cost',
  'total_amount',
  'currency',
  'supplier_name',
  'supplier_contact',
  'delivery_date',
  'status',
  'notes',
  'decided_by',
  'decided_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

async function fetchReceiptRowForUpdate(
  trx: Trx,
  orgId: string,
  projectId: string,
  receiptId: string,
): Promise<RawMaterialReceiptRow | undefined> {
  return (await trx
    .selectFrom('ludy_projects.project_material_receipt')
    .select(RECEIPT_SELECT_COLS)
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', receiptId)
    .forUpdate()
    .executeTakeFirst()) as RawMaterialReceiptRow | undefined;
}

async function hydrateMaterialReceipts(
  trx: Trx,
  orgId: string,
  projectId: string,
  rows: RawMaterialReceiptRow[],
): Promise<{
  items: ProjectMaterialReceiptItem[];
  budgetLineBriefById: Map<string, ProjectMaterialReceiptBudgetLineBrief>;
  siteLogBriefById: Map<string, ProjectMaterialReceiptSiteLogBrief>;
}> {
  if (rows.length === 0) {
    return {
      items: [],
      budgetLineBriefById: new Map(),
      siteLogBriefById: new Map(),
    };
  }

  const budgetLineIds = [
    ...new Set(rows.map((r) => r.budget_line_id).filter((v): v is string => v !== null)),
  ];
  const siteLogIds = [
    ...new Set(rows.map((r) => r.site_log_id).filter((v): v is string => v !== null)),
  ];
  const userIds = [
    ...new Set(
      rows
        .flatMap((r) => [r.created_by, r.decided_by])
        .filter((v): v is string => v !== null),
    ),
  ];

  const [budgetLines, siteLogs, photoCounts, profiles] = await Promise.all([
    budgetLineIds.length > 0
      ? trx
          .selectFrom('ludy_projects.project_budget_line')
          .select(['id', 'code', 'name', 'category', 'revised_amount', 'currency', 'status'])
          .where('org_id', '=', orgId)
          .where('project_id', '=', projectId)
          .where('id', 'in', budgetLineIds)
          .execute()
      : Promise.resolve([]),
    siteLogIds.length > 0
      ? trx
          .selectFrom('ludy_projects.project_site_log')
          .select(['id', 'log_date', 'title', 'status'])
          .where('org_id', '=', orgId)
          .where('project_id', '=', projectId)
          .where('id', 'in', siteLogIds)
          .execute()
      : Promise.resolve([]),
    siteLogIds.length > 0
      ? trx
          .selectFrom('ludy_projects.project_site_log_photo')
          .select(['site_log_id', ({ fn }) => fn.countAll<string>().as('cnt')])
          .where('org_id', '=', orgId)
          .where('project_id', '=', projectId)
          .where('site_log_id', 'in', siteLogIds)
          .groupBy('site_log_id')
          .execute()
      : Promise.resolve([]),
    memberProfilesMap(trx, userIds),
  ]);

  const photoCountBySiteLogId = new Map<string, number>();
  for (const row of photoCounts) {
    photoCountBySiteLogId.set(row.site_log_id, Number(row.cnt ?? 0));
  }

  const budgetLineBriefById = new Map<string, ProjectMaterialReceiptBudgetLineBrief>();
  for (const line of budgetLines) {
    budgetLineBriefById.set(line.id, {
      id: line.id,
      code: line.code,
      name: line.name,
      category: line.category,
      revisedAmount: formatMoney2(money(line.revised_amount)),
      currency: line.currency,
      status: line.status,
    });
  }

  const siteLogBriefById = new Map<string, ProjectMaterialReceiptSiteLogBrief>();
  for (const log of siteLogs) {
    siteLogBriefById.set(log.id, {
      id: log.id,
      logDate: toDateString(log.log_date),
      title: log.title,
      status: log.status,
      photoCount: photoCountBySiteLogId.get(log.id) ?? 0,
    });
  }

  const items: ProjectMaterialReceiptItem[] = rows.map((row) => {
    const bl = row.budget_line_id ? budgetLineBriefById.get(row.budget_line_id) : undefined;
    const sl = row.site_log_id ? siteLogBriefById.get(row.site_log_id) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      budgetLineId: row.budget_line_id,
      budgetLineCode: bl?.code ?? null,
      budgetLineName: bl?.name ?? null,
      budgetLineStatus: bl?.status ?? null,
      siteLogId: row.site_log_id,
      siteLogDate: sl?.logDate ?? null,
      siteLogTitle: sl?.title ?? null,
      siteLogPhotoCount: sl?.photoCount ?? 0,
      expenseId: row.expense_id,
      receiptNumber: row.receipt_number,
      materialName: row.material_name,
      unit: row.unit,
      quantity: formatQuantity4(money(row.quantity)),
      unitCost: formatMoney2(money(row.unit_cost)),
      totalAmount: formatMoney2(money(row.total_amount)),
      currency: row.currency,
      supplierName: row.supplier_name,
      supplierContact: row.supplier_contact,
      deliveryDate: toDateString(row.delivery_date),
      status: row.status,
      notes: row.notes,
      decidedBy: row.decided_by,
      decidedByName: row.decided_by
        ? (profiles.get(row.decided_by)?.displayName ?? profiles.get(row.decided_by)?.email ?? null)
        : null,
      decidedAt: row.decided_at ? toIso(row.decided_at) : null,
      createdBy: row.created_by,
      createdByName:
        profiles.get(row.created_by)?.displayName ?? profiles.get(row.created_by)?.email ?? null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });

  return { items, budgetLineBriefById, siteLogBriefById };
}

async function fetchHydratedReceiptById(
  trx: Trx,
  orgId: string,
  projectId: string,
  receiptId: string,
): Promise<{
  item: ProjectMaterialReceiptItem;
  budgetLine: ProjectMaterialReceiptBudgetLineBrief | null;
  siteLog: ProjectMaterialReceiptSiteLogBrief | null;
} | null> {
  const row = (await trx
    .selectFrom('ludy_projects.project_material_receipt')
    .select(RECEIPT_SELECT_COLS)
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', receiptId)
    .executeTakeFirst()) as RawMaterialReceiptRow | undefined;
  if (!row) return null;
  const { items, budgetLineBriefById, siteLogBriefById } = await hydrateMaterialReceipts(
    trx,
    orgId,
    projectId,
    [row],
  );
  const item = items[0]!;
  return {
    item,
    budgetLine: item.budgetLineId ? (budgetLineBriefById.get(item.budgetLineId) ?? null) : null,
    siteLog: item.siteLogId ? (siteLogBriefById.get(item.siteLogId) ?? null) : null,
  };
}

export async function loadProjectMaterialReceiptSummary(
  trx: Trx,
  orgId: string,
  project: Pick<ProjectRow, 'id' | 'budget_currency'>,
): Promise<ProjectMaterialReceiptSummary> {
  const [receiptRows, budgetLineRows] = await Promise.all([
    trx
      .selectFrom('ludy_projects.project_material_receipt')
      .select(['budget_line_id', 'status', 'total_amount'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', project.id)
      .execute(),
    trx
      .selectFrom('ludy_projects.project_budget_line')
      .select(['id', 'code', 'name', 'category', 'status', 'revised_amount'])
      .where('org_id', '=', orgId)
      .where('project_id', '=', project.id)
      .orderBy('sort_order', 'asc')
      .orderBy('code', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  let draftCount = 0;
  let submittedCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  let approvedSpendDec = ZERO;
  let pendingSpendDec = ZERO;
  let rejectedSpendDec = ZERO;
  let unallocatedApprovedDec = ZERO;
  let unallocatedPendingDec = ZERO;

  type BoqAcc = {
    approvedSpendDec: InstanceType<typeof Decimal>;
    pendingSpendDec: InstanceType<typeof Decimal>;
    rejectedSpendDec: InstanceType<typeof Decimal>;
    receiptCount: number;
    approvedCount: number;
    pendingCount: number;
  };
  const boqAccMap = new Map<string, BoqAcc>();

  const getOrCreateAcc = (budgetLineId: string): BoqAcc => {
    let acc = boqAccMap.get(budgetLineId);
    if (!acc) {
      acc = {
        approvedSpendDec: ZERO,
        pendingSpendDec: ZERO,
        rejectedSpendDec: ZERO,
        receiptCount: 0,
        approvedCount: 0,
        pendingCount: 0,
      };
      boqAccMap.set(budgetLineId, acc);
    }
    return acc;
  };

  for (const row of receiptRows) {
    const amountDec = money(row.total_amount);
    if (row.status === 'draft') {
      draftCount += 1;
      pendingSpendDec = pendingSpendDec.plus(amountDec);
    } else if (row.status === 'submitted') {
      submittedCount += 1;
      pendingSpendDec = pendingSpendDec.plus(amountDec);
    } else if (row.status === 'approved') {
      approvedCount += 1;
      approvedSpendDec = approvedSpendDec.plus(amountDec);
    } else if (row.status === 'rejected') {
      rejectedCount += 1;
      rejectedSpendDec = rejectedSpendDec.plus(amountDec);
    }

    if (row.budget_line_id === null) {
      if (row.status === 'approved') {
        unallocatedApprovedDec = unallocatedApprovedDec.plus(amountDec);
      } else if (row.status === 'draft' || row.status === 'submitted') {
        unallocatedPendingDec = unallocatedPendingDec.plus(amountDec);
      }
    } else {
      const acc = getOrCreateAcc(row.budget_line_id);
      acc.receiptCount += 1;
      if (row.status === 'approved') {
        acc.approvedCount += 1;
        acc.approvedSpendDec = acc.approvedSpendDec.plus(amountDec);
      } else if (row.status === 'draft' || row.status === 'submitted') {
        acc.pendingCount += 1;
        acc.pendingSpendDec = acc.pendingSpendDec.plus(amountDec);
      } else if (row.status === 'rejected') {
        acc.rejectedSpendDec = acc.rejectedSpendDec.plus(amountDec);
      }
    }
  }

  const boqBreakdown: ProjectMaterialReceiptBoqVarianceItem[] = [];
  let overrunBoqLineCount = 0;

  for (const line of budgetLineRows) {
    const acc = boqAccMap.get(line.id);
    if (line.status === 'archived' && (!acc || acc.receiptCount === 0)) {
      continue;
    }
    const revisedDec = money(line.revised_amount).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const lineApprovedDec = acc ? acc.approvedSpendDec : ZERO;
    const linePendingDec = acc ? acc.pendingSpendDec : ZERO;
    const lineRejectedDec = acc ? acc.rejectedSpendDec : ZERO;
    const varianceDec = revisedDec.minus(lineApprovedDec);
    const overrun = lineApprovedDec.greaterThan(revisedDec);
    if (overrun) overrunBoqLineCount += 1;

    let utilizationDec = ZERO;
    if (revisedDec.greaterThan(ZERO)) {
      utilizationDec = lineApprovedDec.mul(HUNDRED).div(revisedDec);
    } else if (lineApprovedDec.greaterThan(ZERO)) {
      utilizationDec = HUNDRED;
    }

    boqBreakdown.push({
      budgetLineId: line.id,
      code: line.code,
      name: line.name,
      category: line.category,
      status: line.status,
      revisedAmount: formatMoney2(revisedDec),
      approvedSpend: formatMoney2(lineApprovedDec),
      pendingSpend: formatMoney2(linePendingDec),
      rejectedSpend: formatMoney2(lineRejectedDec),
      varianceAmount: formatMoney2(varianceDec),
      utilizationPercent: formatMoney2(utilizationDec),
      overrun,
      receiptCount: acc?.receiptCount ?? 0,
      approvedCount: acc?.approvedCount ?? 0,
      pendingCount: acc?.pendingCount ?? 0,
    });
  }

  return {
    projectId: project.id,
    currency: project.budget_currency,
    receiptCount: receiptRows.length,
    draftCount,
    submittedCount,
    approvedCount,
    rejectedCount,
    approvedSpend: formatMoney2(approvedSpendDec),
    pendingSpend: formatMoney2(pendingSpendDec),
    rejectedSpend: formatMoney2(rejectedSpendDec),
    unallocatedApprovedSpend: formatMoney2(unallocatedApprovedDec),
    unallocatedPendingSpend: formatMoney2(unallocatedPendingDec),
    overrunBoqLineCount,
    boqBreakdown,
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectMaterialReceiptList = defineQuery({
  name: 'projects.material_receipt.list',
  input: zProjectMaterialReceiptListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    if (
      input.fromDate !== undefined &&
      input.toDate !== undefined &&
      input.fromDate > input.toDate
    ) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_INVALID_DATE_RANGE',
        422,
        'Ngày bắt đầu lọc không được sau ngày kết thúc',
      );
    }

    const limit = Math.min(input.limit, PROJECT_MATERIAL_RECEIPT_LIST_LIMIT_MAX);
    let q = ctx.trx
      .selectFrom('ludy_projects.project_material_receipt')
      .select(RECEIPT_SELECT_COLS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.status !== undefined) {
      q = q.where('status', '=', input.status);
    }
    if (input.budgetLineId !== undefined) {
      q = q.where('budget_line_id', '=', input.budgetLineId);
    }
    if (input.fromDate !== undefined) {
      q = q.where('delivery_date', '>=', input.fromDate);
    }
    if (input.toDate !== undefined) {
      q = q.where('delivery_date', '<=', input.toDate);
    }
    if (input.search !== undefined && input.search.length > 0) {
      const pattern = `%${escapeIlike(input.search)}%`;
      q = q.where((eb) =>
        eb.or([
          eb(sql<boolean>`material_name ILIKE ${pattern} ESCAPE '\\'`, '=', true),
          eb(sql<boolean>`receipt_number ILIKE ${pattern} ESCAPE '\\'`, '=', true),
          eb(sql<boolean>`supplier_name ILIKE ${pattern} ESCAPE '\\'`, '=', true),
        ]),
      );
    }
    if (input.cursor !== undefined) {
      const cursorDate = input.cursor.deliveryDate;
      const cursorId = input.cursor.id;
      q = q.where(
        sql<boolean>`(delivery_date, id) < (${cursorDate}::date, ${cursorId}::uuid)`,
      );
    }

    const rows = (await q
      .orderBy('delivery_date', 'desc')
      .orderBy('id', 'desc')
      .limit(limit + 1)
      .execute()) as RawMaterialReceiptRow[];

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const [{ items }, summary] = await Promise.all([
      hydrateMaterialReceipts(ctx.trx, ctx.orgId, project.id, pageRows),
      loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project),
    ]);

    const last = items[items.length - 1];
    return {
      projectId: project.id,
      items,
      nextCursor: hasMore && last ? { deliveryDate: last.deliveryDate, id: last.id } : null,
      summary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectMaterialReceiptGet = defineQuery({
  name: 'projects.material_receipt.get',
  input: zProjectMaterialReceiptGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptDetail> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const hydrated = await fetchHydratedReceiptById(ctx.trx, ctx.orgId, project.id, input.receiptId);
    if (!hydrated) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
        404,
        'Không tìm thấy phiếu nhập vật tư công trường này trong dự án',
      );
    }

    return {
      receipt: hydrated.item,
      budgetLine: hydrated.budgetLine,
      siteLog: hydrated.siteLog,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

export const projectMaterialReceiptSummary = defineQuery({
  name: 'projects.material_receipt.summary',
  input: zProjectMaterialReceiptSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptSummaryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const summary = await loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project);
    return {
      summary,
      canManage: canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived',
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const projectMaterialReceiptCreate = defineCommand({
  name: 'projects.material_receipt.create',
  input: zProjectMaterialReceiptCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', [
      'org_id',
      'project_id',
      'budget_line_id',
      'site_log_id',
      'expense_id',
      'receipt_number',
      'material_name',
      'unit',
      'quantity',
      'unit_cost',
      'total_amount',
      'currency',
      'supplier_name',
      'supplier_contact',
      'delivery_date',
      'status',
      'notes',
      'decided_by',
      'decided_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = resolveProjectMaterialReceiptCurrency(project.budget_currency, input.currency);
    const amounts = computeMaterialReceiptAmounts({
      quantity: input.quantity,
      unitCost: input.unitCost,
      currency,
    });

    const budgetLineId = input.budgetLineId ?? null;
    if (budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, budgetLineId);
    }

    const siteLogId = input.siteLogId ?? null;
    if (siteLogId !== null) {
      await assertSiteLogBelongsToProject(ctx.trx, ctx.orgId, project.id, siteLogId);
    }

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_material_receipt')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        budget_line_id: budgetLineId,
        site_log_id: siteLogId,
        expense_id: null,
        receipt_number: input.receiptNumber,
        material_name: input.materialName,
        unit: input.unit,
        quantity: amounts.quantity,
        unit_cost: amounts.unitCost,
        total_amount: amounts.totalAmount,
        currency,
        supplier_name: input.supplierName,
        supplier_contact: input.supplierContact,
        delivery_date: input.deliveryDate,
        status: input.status,
        notes: input.notes,
        decided_by: null,
        decided_at: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const [hydrated, summary] = await Promise.all([
      fetchHydratedReceiptById(ctx.trx, ctx.orgId, project.id, inserted.id),
      loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project),
    ]);
    const receipt = hydrated!.item;

    ctx.audit({
      projectId: project.id,
      receiptId: receipt.id,
      receiptNumber: receipt.receiptNumber,
      materialName: auditValue(PROJECT_MATERIAL_RECEIPT, 'material_name', receipt.materialName),
      supplierName: auditValue(PROJECT_MATERIAL_RECEIPT, 'supplier_name', receipt.supplierName),
      supplierContact: auditValue(PROJECT_MATERIAL_RECEIPT, 'supplier_contact', receipt.supplierContact),
      notes: auditValue(PROJECT_MATERIAL_RECEIPT, 'notes', receipt.notes),
      quantity: receipt.quantity,
      unitCost: receipt.unitCost,
      totalAmount: receipt.totalAmount,
      currency: receipt.currency,
      status: receipt.status,
      budgetLineId: receipt.budgetLineId,
      siteLogId: receipt.siteLogId,
    });
    await ctx.emit('projects.material_receipt.created', {
      projectId: project.id,
      receiptId: receipt.id,
      status: receipt.status,
      totalAmount: receipt.totalAmount,
      currency: receipt.currency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.material_receipt.created',
      'Tạo phiếu nhập vật tư công trường',
    );

    return { receipt, summary };
  },
});

export const projectMaterialReceiptUpdate = defineCommand({
  name: 'projects.material_receipt.update',
  input: zProjectMaterialReceiptUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', [
      'budget_line_id',
      'site_log_id',
      'receipt_number',
      'material_name',
      'unit',
      'quantity',
      'unit_cost',
      'total_amount',
      'supplier_name',
      'supplier_contact',
      'delivery_date',
      'status',
      'notes',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (input.budgetLineId !== undefined && input.budgetLineId !== null) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }
    if (input.siteLogId !== undefined && input.siteLogId !== null) {
      await assertSiteLogBelongsToProject(ctx.trx, ctx.orgId, project.id, input.siteLogId);
    }

    const existing = await fetchReceiptRowForUpdate(ctx.trx, ctx.orgId, project.id, input.receiptId);
    if (!existing) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
        404,
        'Không tìm thấy phiếu nhập vật tư công trường này trong dự án',
      );
    }
    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);

    if (existing.status !== 'draft' && existing.status !== 'submitted') {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_LOCKED',
        409,
        'Chỉ có thể chỉnh sửa phiếu nhập vật tư ở trạng thái nháp hoặc chờ duyệt',
      );
    }

    const nextBudgetLineId =
      input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id;
    const nextSiteLogId = input.siteLogId !== undefined ? input.siteLogId : existing.site_log_id;
    const nextReceiptNumber =
      input.receiptNumber !== undefined ? input.receiptNumber : existing.receipt_number;
    const nextMaterialName =
      input.materialName !== undefined ? input.materialName : existing.material_name;
    const nextUnit = input.unit !== undefined ? input.unit : existing.unit;
    const nextSupplierName =
      input.supplierName !== undefined ? input.supplierName : existing.supplier_name;
    const nextSupplierContact =
      input.supplierContact !== undefined ? input.supplierContact : existing.supplier_contact;
    const nextDeliveryDate =
      input.deliveryDate !== undefined ? input.deliveryDate : toDateString(existing.delivery_date);
    const nextStatus = input.status !== undefined ? input.status : existing.status;
    if (nextStatus !== 'draft' && nextStatus !== 'submitted') {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_LOCKED',
        409,
        'Chỉ có thể đặt trạng thái nháp hoặc chờ duyệt khi cập nhật phiếu nhập vật tư',
      );
    }
    const nextNotes = input.notes !== undefined ? input.notes : existing.notes;

    const amounts = computeMaterialReceiptAmounts({
      quantity: input.quantity !== undefined ? input.quantity : existing.quantity,
      unitCost: input.unitCost !== undefined ? input.unitCost : existing.unit_cost,
      currency: existing.currency,
    });

    await ctx.trx
      .updateTable('ludy_projects.project_material_receipt')
      .set({
        budget_line_id: nextBudgetLineId,
        site_log_id: nextSiteLogId,
        receipt_number: nextReceiptNumber,
        material_name: nextMaterialName,
        unit: nextUnit,
        quantity: amounts.quantity,
        unit_cost: amounts.unitCost,
        total_amount: amounts.totalAmount,
        supplier_name: nextSupplierName,
        supplier_contact: nextSupplierContact,
        delivery_date: nextDeliveryDate,
        status: nextStatus,
        notes: nextNotes,
        updated_at: nextReceiptUpdatedAt(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [hydrated, summary] = await Promise.all([
      fetchHydratedReceiptById(ctx.trx, ctx.orgId, project.id, existing.id),
      loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project),
    ]);
    const receipt = hydrated!.item;

    ctx.audit({
      projectId: project.id,
      receiptId: receipt.id,
      receiptNumber: receipt.receiptNumber,
      materialName: auditValue(PROJECT_MATERIAL_RECEIPT, 'material_name', receipt.materialName),
      supplierName: auditValue(PROJECT_MATERIAL_RECEIPT, 'supplier_name', receipt.supplierName),
      supplierContact: auditValue(PROJECT_MATERIAL_RECEIPT, 'supplier_contact', receipt.supplierContact),
      notes: auditValue(PROJECT_MATERIAL_RECEIPT, 'notes', receipt.notes),
      quantity: receipt.quantity,
      unitCost: receipt.unitCost,
      totalAmount: receipt.totalAmount,
      status: receipt.status,
      budgetLineId: receipt.budgetLineId,
      siteLogId: receipt.siteLogId,
    });
    await ctx.emit('projects.material_receipt.updated', {
      projectId: project.id,
      receiptId: receipt.id,
      status: receipt.status,
      totalAmount: receipt.totalAmount,
    });

    return { receipt, summary };
  },
});

export const projectMaterialReceiptDelete = defineCommand({
  name: 'projects.material_receipt.delete',
  input: zProjectMaterialReceiptDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', ['org_id', 'project_id', 'id']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptDeleteResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchReceiptRowForUpdate(ctx.trx, ctx.orgId, project.id, input.receiptId);
    if (!existing) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
        404,
        'Không tìm thấy phiếu nhập vật tư công trường này trong dự án',
      );
    }
    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);

    if (existing.status !== 'draft' && existing.status !== 'submitted') {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_LOCKED',
        409,
        'Không thể xóa phiếu nhập vật tư đã được phê duyệt hoặc từ chối',
      );
    }

    await ctx.trx
      .deleteFrom('ludy_projects.project_material_receipt')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const summary = await loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project);

    ctx.audit({
      projectId: project.id,
      receiptId: existing.id,
      receiptNumber: existing.receipt_number,
      materialName: auditValue(PROJECT_MATERIAL_RECEIPT, 'material_name', existing.material_name),
      deleted: true,
    });
    await ctx.emit('projects.material_receipt.deleted', {
      projectId: project.id,
      receiptId: existing.id,
    });

    return {
      projectId: project.id,
      receiptId: existing.id,
      deleted: true,
      summary,
    };
  },
});

export const projectMaterialReceiptDecide = defineCommand({
  name: 'projects.material_receipt.decide',
  input: zProjectMaterialReceiptDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_receipt', [
      'status',
      'notes',
      'decided_by',
      'decided_at',
      'expense_id',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'org_id',
      'project_id',
      'budget_line_id',
      'category',
      'title',
      'vendor_name',
      'incurred_on',
      'amount',
      'currency',
      'billable',
      'billed_at',
      'invoice_ref',
      'note',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialReceiptDecideResult> => {
    // Human-only approval gate: userOf() refuses non-user actors (agent/system).
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchReceiptRowForUpdate(ctx.trx, ctx.orgId, project.id, input.receiptId);
    if (!existing) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_NOT_FOUND',
        404,
        'Không tìm thấy phiếu nhập vật tư công trường này trong dự án',
      );
    }
    assertExpectedUpdatedAt(existing.updated_at, input.expectedUpdatedAt);

    if (
      (existing.status !== 'draft' && existing.status !== 'submitted') ||
      existing.expense_id !== null
    ) {
      throw new DomainError(
        'PROJECT_MATERIAL_RECEIPT_LOCKED',
        409,
        'Phiếu nhập vật tư đã được xử lý nên không thể phê duyệt hoặc từ chối lại',
      );
    }

    const nextNotes = input.notes !== undefined ? input.notes : existing.notes;

    if (input.decision === 'reject') {
      await ctx.trx
        .updateTable('ludy_projects.project_material_receipt')
        .set({
          status: 'rejected',
          notes: nextNotes,
          decided_by: userId,
          decided_at: ctx.now,
          updated_at: nextReceiptUpdatedAt(ctx.now, existing.updated_at),
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .execute();

      const [hydrated, summary] = await Promise.all([
        fetchHydratedReceiptById(ctx.trx, ctx.orgId, project.id, existing.id),
        loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project),
      ]);
      const receipt = hydrated!.item;

      ctx.audit({
        projectId: project.id,
        receiptId: receipt.id,
        decision: 'reject',
        notes: auditValue(PROJECT_MATERIAL_RECEIPT, 'notes', receipt.notes),
      });
      await ctx.emit('projects.material_receipt.rejected', {
        projectId: project.id,
        receiptId: receipt.id,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.material_receipt.rejected',
        'Từ chối phiếu nhập vật tư công trường',
      );

      return {
        receipt,
        expenseId: null,
        summary,
        marginSummary: null,
      };
    }

    // Approve path: enforce currency parity, re-verify active BOQ line whenever recordExpense is
    // requested (even for zero-amount receipts), and atomically post project_expense when total > 0.
    const receiptCurrency = resolveProjectMaterialReceiptCurrency(
      project.budget_currency,
      existing.currency,
    );

    if (input.recordExpense && existing.budget_line_id !== null) {
      await assertActiveBudgetLineBelongsToProject(
        ctx.trx,
        ctx.orgId,
        project.id,
        existing.budget_line_id,
      );
    }

    const totalDec = money(existing.total_amount).toDecimalPlaces(
      currencyScale(receiptCurrency),
      Decimal.ROUND_HALF_UP,
    );

    let createdExpenseId: string | null = null;
    let marginSummary: ProjectMarginSummary | null = null;

    if (input.recordExpense && totalDec.greaterThan(ZERO)) {
      const incurredOn = input.incurredOn ?? toDateString(existing.delivery_date);
      const receiptPrefix = existing.receipt_number.trim();
      const expenseTitle = sliceUtf16Safe(
        receiptPrefix ? `${receiptPrefix}: ${existing.material_name}` : existing.material_name,
        200,
      );
      const supplierTrimmed = existing.supplier_name.trim();
      const expenseVendorName = supplierTrimmed ? sliceUtf16Safe(supplierTrimmed, 120) : null;
      const expenseInvoiceRef = receiptPrefix ? sliceUtf16Safe(receiptPrefix, 120) : null;
      const baseNote = supplierTrimmed
        ? `Nhập vật tư công trường: ${existing.material_name} (${formatQuantity4(money(existing.quantity))} ${existing.unit}, NCC: ${supplierTrimmed})`
        : `Nhập vật tư công trường: ${existing.material_name} (${formatQuantity4(money(existing.quantity))} ${existing.unit})`;
      const expenseNote = sliceUtf16Safe(
        nextNotes ? `${baseNote} - ${nextNotes}` : baseNote,
        1000,
      );

      const insertedExpense = await ctx.trx
        .insertInto('ludy_projects.project_expense')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          budget_line_id: existing.budget_line_id,
          category: 'other',
          title: expenseTitle,
          vendor_name: expenseVendorName,
          incurred_on: incurredOn,
          amount: totalDec.toFixed(4),
          currency: receiptCurrency,
          billable: input.billable,
          billed_at: null,
          invoice_ref: expenseInvoiceRef,
          note: expenseNote,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      createdExpenseId = insertedExpense.id;
    }

    await ctx.trx
      .updateTable('ludy_projects.project_material_receipt')
      .set({
        status: 'approved',
        notes: nextNotes,
        decided_by: userId,
        decided_at: ctx.now,
        expense_id: createdExpenseId,
        updated_at: nextReceiptUpdatedAt(ctx.now, existing.updated_at),
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    if (createdExpenseId !== null) {
      marginSummary = await syncProjectCostAlertState(ctx, project);
    }

    const [hydrated, summary] = await Promise.all([
      fetchHydratedReceiptById(ctx.trx, ctx.orgId, project.id, existing.id),
      loadProjectMaterialReceiptSummary(ctx.trx, ctx.orgId, project),
    ]);
    const receipt = hydrated!.item;

    ctx.audit({
      projectId: project.id,
      receiptId: receipt.id,
      decision: 'approve',
      totalAmount: receipt.totalAmount,
      currency: receipt.currency,
      recordExpense: input.recordExpense,
      expenseId: createdExpenseId,
      notes: auditValue(PROJECT_MATERIAL_RECEIPT, 'notes', receipt.notes),
    });
    await ctx.emit('projects.material_receipt.approved', {
      projectId: project.id,
      receiptId: receipt.id,
      expenseId: createdExpenseId,
      totalAmount: receipt.totalAmount,
      currency: receipt.currency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.material_receipt.approved',
      'Phê duyệt phiếu nhập vật tư công trường',
    );

    return {
      receipt,
      expenseId: createdExpenseId,
      summary,
      marginSummary,
    };
  },
});

export const projectMaterialReceiptCommands = [
  projectMaterialReceiptCreate,
  projectMaterialReceiptUpdate,
  projectMaterialReceiptDelete,
  projectMaterialReceiptDecide,
] as const;

export const projectMaterialReceiptQueries = [
  projectMaterialReceiptList,
  projectMaterialReceiptGet,
  projectMaterialReceiptSummary,
] as const;
