// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 2 (#11386): Project Materials & Warehouse Stock Consumption Bridge into Live Margin
// and Portfolio Profitability.
// Strict module boundaries: NEVER imports Finance code and NEVER queries Finance tables directly.
// All cross-module Finance stock reads and writes route through ctx.query / ctx.run gated by isFinanceActive.
// Zero project_expense rows are ever created for materials (zero double-counting with month-end COGS Dr 632 / Cr 156|152).
import { sql } from 'kysely';
import {
  PROJECT_MATERIAL_ITEM_CODE_MAX,
  PROJECT_MATERIAL_ITEM_NAME_MAX,
  PROJECT_MATERIAL_LIST_LIMIT,
  PROJECT_MATERIAL_SYNC_MAX,
  PROJECT_MATERIAL_UNIT_MAX,
  auditValue,
  tableWrite,
  zProjectMaterialFinanceCatalogInput,
  zProjectMaterialGetInput,
  zProjectMaterialIssueInput,
  zProjectMaterialLinkFinanceMoveInput,
  zProjectMaterialListInput,
  zProjectMaterialReturnInput,
  zProjectMaterialSyncFinanceCostsInput,
  zProjectMaterialUpdateManualInput,
  type ProjectBudgetCurrency,
  type ProjectMaterialFinanceCatalogItem,
  type ProjectMaterialFinanceCatalogResult,
  type ProjectMaterialFinanceOutboundMove,
  type ProjectMaterialGetResult,
  type ProjectMaterialIssue,
  type ProjectMaterialIssueMutateResult,
  type ProjectMaterialListResult,
  type ProjectMaterialReturn,
  type ProjectMaterialReturnKindContract,
  type ProjectMaterialReturnResult,
  type ProjectMaterialSourceKindContract,
  type ProjectMaterialStatusContract,
  type ProjectMaterialSyncFinanceCostsResult,
  type StockCard,
  type StockItem,
  type StockMove,
  type StockReportRow,
  type StockWarehouseListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { loadExpenseProject, toDateString, toIso } from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertActiveBudgetLineBelongsToProject,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  canWriteProject,
  formatCostDecimalOutput,
  loadProject,
  loadProjectMarginSummary,
  memberProfilesMap,
  syncProjectCostAlertState,
  userOf,
  type Trx,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_MATERIAL_ISSUE = TABLES.ludy_projects.project_material_issue;
const PROJECT_MATERIAL_RETURN = TABLES.ludy_projects.project_material_return;

const ZERO = new Decimal(0);
const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;

const projectTarget = (input: { projectId: string }) => ({
  type: 'projects.project',
  id: input.projectId,
});

function normalizeOptionalText(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out.trimEnd();
}

function sanitizeFinanceText(text: string): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    out += cp <= 0x1f || cp === 0x7f ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function trimDecimalDisplay(value: string): string {
  const trimmed = value.includes('.') ? value.replace(/\.?0+$/, '') : value;
  return trimmed === '' || trimmed === '-0' ? '0' : trimmed;
}

function formatQuantityOutput(value: string): string {
  return trimDecimalDisplay(money(value).toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6));
}

function normalizePositiveQuantityInput(value: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_MATERIAL_INVALID_QUANTITY', 422, 'Số lượng vật tư không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_MATERIAL_INVALID_QUANTITY', 422, 'Số lượng vật tư phải lớn hơn 0');
  }
  return parsed.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
}

function normalizeUnitCostInput(value: string): string {
  let parsed: InstanceType<typeof Decimal>;
  try {
    parsed = money(value);
  } catch {
    throw new DomainError('PROJECT_MATERIAL_INVALID_UNIT_COST', 422, 'Đơn giá vật tư không hợp lệ');
  }
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError('PROJECT_MATERIAL_INVALID_UNIT_COST', 422, 'Đơn giá vật tư không được âm');
  }
  return parsed.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
}

function assertMaterialCurrencyMatchesProject(
  requestedCurrency: ProjectBudgetCurrency | undefined,
  projectCurrency: ProjectBudgetCurrency,
): ProjectBudgetCurrency {
  const effective = requestedCurrency ?? projectCurrency;
  if (effective !== projectCurrency) {
    throw new DomainError(
      'PROJECT_MATERIAL_CURRENCY_MISMATCH',
      422,
      'Đơn vị tiền tệ vật tư phải khớp với tiền tệ dự toán của dự án',
    );
  }
  return effective;
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

async function databaseTodayVn(trx: Trx): Promise<string> {
  const { rows } = await sql<{ today_vn: string }>`
    SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`.execute(trx);
  return rows[0]?.today_vn ?? new Date().toISOString().slice(0, 10);
}

/**
 * Converts a Finance stock unit cost (denominated in org `bookCurrency`) into `projectCurrency`
 * using the same FX rate convention as cash advances (`exchangeRate` = units of `bookCurrency`
 * per 1 unit of `projectCurrency`, e.g. `25450` VND per 1 USD -> `bookUnitCost / 25450`).
 */
export function convertBookUnitCostToProjectCurrency(
  bookUnitCost: string | null,
  projectCurrency: ProjectBudgetCurrency,
  bookCurrency: string,
  exchangeRate: string | null | undefined,
): { unitCost: string; appliedRate: string | null } {
  const normalizedBook = bookCurrency.trim().toUpperCase();
  if (projectCurrency === normalizedBook) {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'PROJECT_MATERIAL_UNEXPECTED_RATE',
        422,
        'Dự án cùng đồng tiền sổ sách không sử dụng tỷ giá quy đổi',
      );
    }
    if (bookUnitCost === null || bookUnitCost.trim() === '') {
      return { unitCost: '0.0000', appliedRate: null };
    }
    const costDec = money(bookUnitCost);
    if (!costDec.isFinite() || costDec.isNegative()) {
      return { unitCost: '0.0000', appliedRate: null };
    }
    return {
      unitCost: costDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4),
      appliedRate: null,
    };
  }

  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'PROJECT_MATERIAL_RATE_REQUIRED',
      422,
      'Dự án dùng ngoại tệ khác đồng tiền sổ sách bắt buộc nhập tỷ giá quy đổi do người dùng xác nhận',
    );
  }
  const rateDec = money(exchangeRate);
  if (!rateDec.isFinite() || rateDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_MATERIAL_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang đồng tiền sổ sách phải lớn hơn 0',
    );
  }
  if (bookUnitCost === null || bookUnitCost.trim() === '') {
    return { unitCost: '0.0000', appliedRate: exchangeRate };
  }
  const costDec = money(bookUnitCost);
  if (!costDec.isFinite() || costDec.isNegative()) {
    return { unitCost: '0.0000', appliedRate: exchangeRate };
  }
  const converted = costDec.div(rateDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return { unitCost: converted.toFixed(4), appliedRate: exchangeRate };
}

export function computeMaterialNetAmount(row: {
  quantity: string;
  returned_quantity: string;
  unit_cost: string;
  status: string;
}): { netQuantity: string; netCostAmount: string } {
  if (row.status === 'voided') {
    return { netQuantity: '0', netCostAmount: '0.0000' };
  }
  const qty = money(row.quantity);
  const ret = money(row.returned_quantity);
  const netQty = qty.greaterThan(ret) ? qty.minus(ret) : ZERO;
  const netCost = netQty.mul(money(row.unit_cost)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return {
    netQuantity: trimDecimalDisplay(netQty.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6)),
    netCostAmount: netCost.toFixed(4),
  };
}

interface RawMaterialIssueRow {
  id: string;
  project_id: string;
  task_id: string | null;
  milestone_id: string | null;
  budget_line_id: string | null;
  source_kind: string;
  finance_stock_item_id: string | null;
  finance_warehouse_id: string | null;
  finance_stock_move_id: string | null;
  finance_proposal_id: string | null;
  item_code: string | null;
  item_name: string;
  unit: string;
  issued_on: Date | string;
  quantity: string;
  returned_quantity: string;
  unit_cost: string;
  unit_cost_provisional: boolean;
  currency: string;
  status: string;
  note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  return_count: number;
}

interface RawMaterialReturnRow {
  id: string;
  project_id: string;
  issue_id: string;
  returned_on: Date | string;
  quantity: string;
  return_kind: string;
  return_note: string | null;
  finance_return_move_id: string | null;
  finance_return_proposal_id: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function hydrateMaterialIssues(
  rows: ReadonlyArray<RawMaterialIssueRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
  canManageFlag: boolean,
): ProjectMaterialIssue[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    const { netQuantity, netCostAmount } = computeMaterialNetAmount(row);
    return {
      id: row.id,
      projectId: row.project_id,
      taskId: row.task_id,
      milestoneId: row.milestone_id,
      budgetLineId: row.budget_line_id,
      sourceKind: row.source_kind as ProjectMaterialSourceKindContract,
      financeStockItemId: row.finance_stock_item_id,
      financeWarehouseId: row.finance_warehouse_id,
      financeStockMoveId: row.finance_stock_move_id,
      financeProposalId: row.finance_proposal_id,
      itemCode: row.item_code,
      itemName: row.item_name,
      unit: row.unit,
      issuedOn: toDateString(row.issued_on),
      quantity: formatQuantityOutput(row.quantity),
      returnedQuantity: formatQuantityOutput(row.returned_quantity),
      netQuantity,
      unitCost: formatCostDecimalOutput(row.unit_cost) ?? '0.0000',
      unitCostProvisional: Boolean(row.unit_cost_provisional),
      netCostAmount,
      currency: row.currency as ProjectBudgetCurrency,
      status: row.status as ProjectMaterialStatusContract,
      note: row.note,
      returnCount: Number(row.return_count ?? 0),
      createdBy: row.created_by,
      createdByDisplayName: profile ? profile.displayName ?? profile.email ?? null : null,
      canManage: canManageFlag,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

function hydrateMaterialReturns(
  rows: ReadonlyArray<RawMaterialReturnRow>,
  profiles: ReadonlyMap<string, { displayName: string | null; email: string | null }>,
): ProjectMaterialReturn[] {
  return rows.map((row) => {
    const profile = row.created_by ? profiles.get(row.created_by) : undefined;
    return {
      id: row.id,
      projectId: row.project_id,
      issueId: row.issue_id,
      returnedOn: toDateString(row.returned_on),
      quantity: formatQuantityOutput(row.quantity),
      returnKind: row.return_kind as ProjectMaterialReturnKindContract,
      returnNote: row.return_note,
      financeReturnMoveId: row.finance_return_move_id,
      financeReturnProposalId: row.finance_return_proposal_id,
      createdBy: row.created_by,
      createdByDisplayName: profile ? profile.displayName ?? profile.email ?? null : null,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

async function fetchMaterialIssueRowById(
  trx: Trx,
  orgId: string,
  projectId: string,
  issueId: string,
  lock: boolean,
): Promise<RawMaterialIssueRow | undefined> {
  if (lock) {
    // Lock the bare issue row first (PostgreSQL forbids FOR UPDATE with aggregate subqueries).
    const { rows: lockRows } = await sql<{ id: string }>`
      SELECT pmi.id
      FROM ludy_projects.project_material_issue pmi
      WHERE pmi.org_id = ${orgId}::uuid
        AND pmi.project_id = ${projectId}::uuid
        AND pmi.id = ${issueId}::uuid
      FOR UPDATE OF pmi
      LIMIT 1`.execute(trx);
    if (lockRows.length === 0) return undefined;
  }

  const { rows } = await sql<RawMaterialIssueRow>`
    SELECT
      pmi.id,
      pmi.project_id,
      pmi.task_id,
      pmi.milestone_id,
      pmi.budget_line_id,
      pmi.source_kind,
      pmi.finance_stock_item_id,
      pmi.finance_warehouse_id,
      pmi.finance_stock_move_id,
      pmi.finance_proposal_id,
      pmi.item_code,
      pmi.item_name,
      pmi.unit,
      pmi.issued_on::text AS issued_on,
      pmi.quantity::text AS quantity,
      pmi.returned_quantity::text AS returned_quantity,
      pmi.unit_cost::text AS unit_cost,
      pmi.unit_cost_provisional,
      pmi.currency,
      pmi.status,
      pmi.note,
      pmi.created_by,
      pmi.created_at,
      pmi.updated_at,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_projects.project_material_return pmr
        WHERE pmr.org_id = pmi.org_id
          AND pmr.project_id = pmi.project_id
          AND pmr.issue_id = pmi.id
      ) AS return_count
    FROM ludy_projects.project_material_issue pmi
    WHERE pmi.org_id = ${orgId}::uuid
      AND pmi.project_id = ${projectId}::uuid
      AND pmi.id = ${issueId}::uuid
    LIMIT 1`.execute(trx);
  return rows[0];
}

async function fetchReturnsByIssueId(
  trx: Trx,
  orgId: string,
  projectId: string,
  issueId: string,
): Promise<RawMaterialReturnRow[]> {
  const { rows } = await sql<RawMaterialReturnRow>`
    SELECT
      pmr.id,
      pmr.project_id,
      pmr.issue_id,
      pmr.returned_on::text AS returned_on,
      pmr.quantity::text AS quantity,
      pmr.return_kind,
      pmr.return_note,
      pmr.finance_return_move_id,
      pmr.finance_return_proposal_id,
      pmr.created_by,
      pmr.created_at,
      pmr.updated_at
    FROM ludy_projects.project_material_return pmr
    WHERE pmr.org_id = ${orgId}::uuid
      AND pmr.project_id = ${projectId}::uuid
      AND pmr.issue_id = ${issueId}::uuid
    ORDER BY pmr.returned_on DESC, pmr.created_at DESC, pmr.id DESC`.execute(trx);
  return rows;
}

async function assertTaskBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_task')
    .select('task_id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('task_id', '=', taskId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PROJECT_TASK_NOT_FOUND', 404, 'Không tìm thấy công việc này trong dự án');
  }
}

async function assertMilestoneBelongsToProject(
  trx: Trx,
  orgId: string,
  projectId: string,
  milestoneId: string,
): Promise<void> {
  const row = await trx
    .selectFrom('ludy_projects.project_milestone')
    .select('id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('id', '=', milestoneId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PROJECT_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');
  }
}

async function loadTenantBookCurrency(trx: Trx, orgId: string): Promise<string> {
  const tenantLocale = await trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', orgId)
    .executeTakeFirstOrThrow();
  return tenantLocale.base_currency;
}

async function readFinanceStockCard(
  ctx: Pick<QueryContext, 'query'>,
  itemId: string,
  month: string,
): Promise<StockCard | null> {
  const res = await ctx.query<StockCard>('finance.stock.card', { itemId, month });
  return res.status === 'ok' ? res.value : null;
}

// Reads one stock move by id, so the answer never depends on how many newer moves the item has (#11802).
async function readFinanceStockMove(
  ctx: Pick<QueryContext, 'query'>,
  itemId: string,
  moveId: string,
): Promise<StockMove | undefined> {
  const res = await ctx.query<StockMove[]>('finance.stock_move.list', { itemId, moveId, limit: 1 });
  return res.status === 'ok' ? res.value.find((m) => m.id === moveId) : undefined;
}

const stockMoveUnverified = () =>
  new DomainError(
    'PROJECT_MATERIAL_FINANCE_MOVE_UNVERIFIED',
    409,
    'Không thể xác minh phát sinh kho này bên Tài chính. Hãy kiểm tra bên Tài chính rồi thử lại, hoặc khi hoàn nhập, tắt đồng bộ kho để chỉ hoàn nhập phần dự án.',
  );

// The move a nested Finance command just wrote, with the date Finance really booked it on. Fails closed:
// the throw rolls the whole command back, the Finance move included.
async function requireRecordedStockMove(
  ctx: Pick<QueryContext, 'query'>,
  itemId: string,
  moveId: string,
): Promise<StockMove> {
  const move = await readFinanceStockMove(ctx, itemId, moveId);
  if (!move) throw stockMoveUnverified();
  return move;
}

// Prefers the exact per-move unit cost (FIFO layer / moving average) from `finance.stock.card`
// for the linked `financeStockMoveId`, falling back to the card's monthly unit cost only when
// the move is absent from the card or the card row omits `unitCost`.
function resolveCardMoveUnitCost(
  card: StockCard,
  financeStockMoveId: string | null | undefined,
): string | null {
  if (financeStockMoveId) {
    const moveRow = card.moves.find((m) => m.id === financeStockMoveId);
    if (moveRow && moveRow.unitCost !== undefined) {
      return moveRow.unitCost;
    }
  }
  return card.unitCost;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const projectMaterialList = defineQuery({
  name: 'projects.material.list',
  input: zProjectMaterialListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialListResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const limit = input.limit ?? PROJECT_MATERIAL_LIST_LIMIT;
    const offset = input.offset ?? 0;

    let filterSql = sql`pmi.org_id = ${ctx.orgId}::uuid AND pmi.project_id = ${project.id}::uuid`;
    if (input.budgetLineId !== undefined) {
      filterSql = sql`${filterSql} AND pmi.budget_line_id = ${input.budgetLineId}::uuid`;
    }
    if (input.status !== undefined) {
      filterSql = sql`${filterSql} AND pmi.status = ${input.status}`;
    }
    if (input.sourceKind !== undefined) {
      filterSql = sql`${filterSql} AND pmi.source_kind = ${input.sourceKind}`;
    }

    const [{ rows: countRows }, { rows: rawRows }, { rows: summaryRows }, marginSummary] =
      await Promise.all([
        sql<{ n: number }>`
          SELECT pg_catalog.count(*)::int AS n
          FROM ludy_projects.project_material_issue pmi
          WHERE ${filterSql}`.execute(ctx.trx),
        sql<RawMaterialIssueRow>`
          SELECT
            pmi.id,
            pmi.project_id,
            pmi.task_id,
            pmi.milestone_id,
            pmi.budget_line_id,
            pmi.source_kind,
            pmi.finance_stock_item_id,
            pmi.finance_warehouse_id,
            pmi.finance_stock_move_id,
            pmi.finance_proposal_id,
            pmi.item_code,
            pmi.item_name,
            pmi.unit,
            pmi.issued_on::text AS issued_on,
            pmi.quantity::text AS quantity,
            pmi.returned_quantity::text AS returned_quantity,
            pmi.unit_cost::text AS unit_cost,
            pmi.unit_cost_provisional,
            pmi.currency,
            pmi.status,
            pmi.note,
            pmi.created_by,
            pmi.created_at,
            pmi.updated_at,
            (
              SELECT pg_catalog.count(*)::int
              FROM ludy_projects.project_material_return pmr
              WHERE pmr.org_id = pmi.org_id
                AND pmr.project_id = pmi.project_id
                AND pmr.issue_id = pmi.id
            ) AS return_count
          FROM ludy_projects.project_material_issue pmi
          WHERE ${filterSql}
          ORDER BY pmi.issued_on DESC, pmi.created_at DESC, pmi.id DESC
          LIMIT ${limit}
          OFFSET ${offset}`.execute(ctx.trx),
        sql<{
          total_issued_count: number;
          active_issue_count: number;
          total_net_cost_amount: string;
          provisional_count: number;
          manual_count: number;
          finance_stock_count: number;
        }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE pmi.status <> 'voided')::int AS total_issued_count,
            pg_catalog.count(*) FILTER (WHERE pmi.status IN ('issued', 'partially_returned'))::int AS active_issue_count,
            COALESCE(
              pg_catalog.sum(
                CASE
                  WHEN pmi.status <> 'voided' AND pmi.currency = ${project.budget_currency}
                  THEN pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
                  ELSE 0
                END
              ),
              0
            )::text AS total_net_cost_amount,
            pg_catalog.count(*) FILTER (
              WHERE pmi.status <> 'voided'
                AND pmi.unit_cost_provisional IS TRUE
                AND (pmi.quantity - pmi.returned_quantity) > 0
            )::int AS provisional_count,
            pg_catalog.count(*) FILTER (WHERE pmi.status <> 'voided' AND pmi.source_kind = 'manual')::int AS manual_count,
            pg_catalog.count(*) FILTER (WHERE pmi.status <> 'voided' AND pmi.source_kind = 'finance_stock')::int AS finance_stock_count
          FROM ludy_projects.project_material_issue pmi
          WHERE pmi.org_id = ${ctx.orgId}::uuid
            AND pmi.project_id = ${project.id}::uuid`.execute(ctx.trx),
        loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
      ]);

    const creatorIds = rawRows
      .map((r) => r.created_by)
      .filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const canManageProj = canManageProject(ctx.role, userId, project.owner_user_id);
    const canWrite = canWriteProject(ctx.role, project.status);
    const canDirectStockWrite = ctx.role === 'owner' || ctx.role === 'admin';
    const items = hydrateMaterialIssues(rawRows, profiles, canManageProj && project.status !== 'archived');
    const totalCount = Number(countRows[0]?.n ?? 0);
    const agg = summaryRows[0];
    const provisionalCount = Number(agg?.provisional_count ?? 0);

    return {
      projectId: project.id,
      projectCurrency: project.budget_currency,
      items,
      totalCount,
      hasMore: offset + items.length < totalCount,
      summary: {
        totalIssuedCount: Number(agg?.total_issued_count ?? 0),
        activeIssueCount: Number(agg?.active_issue_count ?? 0),
        totalNetCostAmount: formatCostDecimalOutput(agg?.total_net_cost_amount ?? '0') ?? '0.0000',
        provisionalCount,
        hasProvisionalCost: provisionalCount > 0,
        manualCount: Number(agg?.manual_count ?? 0),
        financeStockCount: Number(agg?.finance_stock_count ?? 0),
      },
      canManageProject: canManageProj,
      canWrite,
      canDirectStockWrite,
      marginSummary,
    };
  },
});

export const projectMaterialGet = defineQuery({
  name: 'projects.material.get',
  input: zProjectMaterialGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialGetResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const [rawIssue, rawReturns, marginSummary] = await Promise.all([
      fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, input.issueId, false),
      fetchReturnsByIssueId(ctx.trx, ctx.orgId, project.id, input.issueId),
      loadProjectMarginSummary(ctx.trx, ctx.orgId, project),
    ]);
    if (!rawIssue) {
      throw new DomainError('PROJECT_MATERIAL_NOT_FOUND', 404, 'Không tìm thấy phiếu xuất vật tư này');
    }

    const userIds = [
      ...(rawIssue.created_by ? [rawIssue.created_by] : []),
      ...rawReturns.map((r) => r.created_by).filter((id): id is string => id !== null),
    ];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const canEdit = canManageProject(ctx.role, userId, project.owner_user_id) && project.status !== 'archived';
    const issue = hydrateMaterialIssues([rawIssue], profiles, canEdit)[0]!;
    const returns = hydrateMaterialReturns(rawReturns, profiles);

    return { issue, returns, marginSummary };
  },
});

export const projectMaterialFinanceCatalog = defineQuery({
  name: 'projects.material.finance_catalog',
  input: zProjectMaterialFinanceCatalogInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMaterialFinanceCatalogResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const [todayVn, bookCurrency, financeOn] = await Promise.all([
      databaseTodayVn(ctx.trx),
      loadTenantBookCurrency(ctx.trx, ctx.orgId),
      isFinanceActive(ctx),
    ]);
    const month = input.month ?? todayVn.slice(0, 7);
    const canDirectStockWrite = ctx.role === 'owner' || ctx.role === 'admin';

    if (!financeOn) {
      return {
        projectId: project.id,
        projectCurrency: project.budget_currency,
        financeEnabled: false,
        bookCurrency,
        canDirectStockWrite,
        month,
        items: [],
        warehouses: [],
        outboundMoves: [],
      };
    }

    let effectiveLegalEntityId = input.legalEntityId;
    let warehouses: StockWarehouseListResult['warehouses'];
    let itemsRes;
    let reportRes;

    if (input.warehouseId && !effectiveLegalEntityId) {
      const warehousesRes = await ctx.query<StockWarehouseListResult>('finance.stock_warehouse.list', {
        includeInactive: false,
      });
      warehouses = warehousesRes.status === 'ok' ? warehousesRes.value.warehouses : [];
      const matchedWarehouse = warehouses.find((w) => w.id === input.warehouseId);
      if (matchedWarehouse) {
        effectiveLegalEntityId = matchedWarehouse.legalEntityId;
      }
      [itemsRes, reportRes] = await Promise.all([
        ctx.query<StockItem[]>('finance.stock_item.list', {
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          ...(input.search ? { search: input.search } : {}),
          includeInactive: false,
          limit: 200,
        }),
        ctx.query<StockReportRow[]>('finance.stock.report', {
          month,
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          warehouseId: input.warehouseId,
        }),
      ]);
    } else {
      const [iRes, warehousesRes, rRes] = await Promise.all([
        ctx.query<StockItem[]>('finance.stock_item.list', {
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          ...(input.search ? { search: input.search } : {}),
          includeInactive: false,
          limit: 200,
        }),
        ctx.query<StockWarehouseListResult>('finance.stock_warehouse.list', {
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          includeInactive: false,
        }),
        ctx.query<StockReportRow[]>('finance.stock.report', {
          month,
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}),
        }),
      ]);
      itemsRes = iRes;
      warehouses = warehousesRes.status === 'ok' ? warehousesRes.value.warehouses : [];
      reportRes = rRes;
    }

    const stockItems = itemsRes.status === 'ok' ? itemsRes.value : [];
    const reportRows = reportRes.status === 'ok' ? reportRes.value : [];
    const reportByItemId = new Map(reportRows.map((r) => [r.itemId, r]));

    const items: ProjectMaterialFinanceCatalogItem[] = stockItems.map((item) => {
      const rep = reportByItemId.get(item.id);
      return {
        id: item.id,
        legalEntityId: item.legalEntityId,
        code: item.code,
        name: item.name,
        unit: item.unit,
        stockAccount: item.stockAccount,
        onHand: input.warehouseId && rep ? rep.closingQuantity : item.onHand,
        unitCost: rep?.unitCost ?? null,
        provisional: rep ? !rep.closed : true,
        costingMethod: rep?.costingMethod ?? null,
        trackLots: item.trackLots,
      };
    });

    let outboundMoves: ProjectMaterialFinanceOutboundMove[] = [];
    if (input.itemId) {
      try {
        const movesRes = await ctx.query<StockMove[]>('finance.stock_move.list', {
          itemId: input.itemId,
          ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}),
          limit: 500,
        });
        if (movesRes.status === 'ok' && movesRes.value.length > 0) {
          const returnedOutIds = new Set(
            movesRes.value
              .filter((m) => m.source === 'manual_return' && !m.reversed && m.returnOfMoveId !== null)
              .map((m) => m.returnOfMoveId as string),
          );
          const candidates = movesRes.value.filter(
            (m) =>
              money(m.quantity).isNegative() &&
              !m.reversed &&
              !m.isOpening &&
              m.source === 'manual' &&
              !returnedOutIds.has(m.id),
          );
          if (candidates.length > 0) {
            const candidateIds = candidates.map((m) => m.id);
            const { rows: linkedRows } = await sql<{ finance_stock_move_id: string }>`
              SELECT pmi.finance_stock_move_id::text AS finance_stock_move_id
              FROM ludy_projects.project_material_issue pmi
              WHERE pmi.org_id = ${ctx.orgId}::uuid
                AND pmi.finance_stock_move_id = ANY(${candidateIds}::uuid[])`.execute(ctx.trx);
            const linkedSet = new Set(linkedRows.map((r) => r.finance_stock_move_id));
            outboundMoves = candidates
              .filter((m) => !linkedSet.has(m.id))
              .map((m) => ({
                moveId: m.id,
                itemId: m.itemId,
                warehouseId: m.warehouseId ?? null,
                date: m.date,
                quantity: formatQuantityOutput(money(m.quantity).abs().toFixed(6)),
                source: m.source,
              }));
          }
        }
      } catch (err) {
        if (
          !(
            err instanceof DomainError &&
            (err.status === 403 || err.status === 404 || err.code === 'STOCK_WAREHOUSE_ENTITY_MISMATCH')
          )
        ) {
          throw err;
        }
      }
    }

    return {
      projectId: project.id,
      projectCurrency: project.budget_currency,
      financeEnabled: true,
      bookCurrency,
      canDirectStockWrite,
      month,
      items,
      warehouses,
      outboundMoves,
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const projectMaterialIssue = defineCommand({
  name: 'projects.material.issue',
  input: zProjectMaterialIssueInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: `finance_stock` calls nested `ctx.run('finance.stock_move.record', ...)`,
  // matching modules/projects/src/cash-advances.ts and expense-finance-handoff.ts.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialIssueMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const currency = assertMaterialCurrencyMatchesProject(input.currency, project.budget_currency);
    const quantityFixed = normalizePositiveQuantityInput(input.quantity);
    const quantityPlain = formatQuantityOutput(quantityFixed);
    const note = normalizeOptionalText(input.note) ?? null;

    if (input.taskId) {
      await assertTaskBelongsToProject(ctx.trx, ctx.orgId, project.id, input.taskId);
    }
    if (input.milestoneId) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.budgetLineId) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    let sourceKind: ProjectMaterialSourceKindContract = input.sourceKind;
    let financeStockItemId: string | null = null;
    let financeWarehouseId: string | null = null;
    let financeStockMoveId: string | null = null;
    let itemCode: string | null = null;
    let itemName: string;
    let unit: string;
    let issuedOn = input.issuedOn;
    let unitCost: string;
    let unitCostProvisional = false;

    if (sourceKind === 'manual') {
      if (!input.itemName || input.itemName.trim() === '') {
        throw new DomainError('PROJECT_MATERIAL_ITEM_NAME_REQUIRED', 422, 'Vui lòng nhập tên vật tư');
      }
      if (!input.unit || input.unit.trim() === '') {
        throw new DomainError('PROJECT_MATERIAL_UNIT_REQUIRED', 422, 'Vui lòng nhập đơn vị tính');
      }
      if (input.unitCost === undefined) {
        throw new DomainError('PROJECT_MATERIAL_UNIT_COST_REQUIRED', 422, 'Vui lòng nhập đơn giá vật tư');
      }
      itemCode = normalizeOptionalText(input.itemCode) ?? null;
      itemName = sliceUtf16Safe(input.itemName.trim(), PROJECT_MATERIAL_ITEM_NAME_MAX);
      unit = sliceUtf16Safe(input.unit.trim(), PROJECT_MATERIAL_UNIT_MAX);
      unitCost = normalizeUnitCostInput(input.unitCost);
      unitCostProvisional = false;
    } else {
      if (!(await isFinanceActive(ctx))) {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
          module: 'finance',
        });
      }
      if (ctx.role !== 'owner' && ctx.role !== 'admin') {
        throw new DomainError(
          'PROJECT_MATERIAL_FINANCE_STOCK_FORBIDDEN',
          403,
          'Chỉ chủ sở hữu hoặc quản trị viên mới được xuất kho trực tiếp sang Tài chính. Quản lý dự án có thể liên kết phiếu xuất kho đã lập sẵn bằng thao tác liên kết phiếu xuất.',
        );
      }
      if (!input.financeStockItemId) {
        throw new DomainError('PROJECT_MATERIAL_ITEM_REQUIRED', 422, 'Vui lòng chọn mặt hàng trong kho Tài chính');
      }

      const bookCurrency = await loadTenantBookCurrency(ctx.trx, ctx.orgId);
      // Validate FX rules before mutating Finance stock so we never record a move only to reject on FX.
      convertBookUnitCostToProjectCurrency('0', currency, bookCurrency, input.exchangeRate);

      const recorded = await ctx.run<{ id: string }>('finance.stock_move.record', {
        itemId: input.financeStockItemId,
        date: input.issuedOn,
        quantity: `-${quantityPlain}`,
        ...(input.financeWarehouseId ? { warehouseId: input.financeWarehouseId } : {}),
        ...(input.financeLotId ? { lotId: input.financeLotId } : {}),
      });

      // Finance may advance move_date past a closed period or confirmed stock count: read the created move
      // back by its id and align issued_on and the costing month with it (#11802).
      const actualMove = await requireRecordedStockMove(ctx, input.financeStockItemId, recorded.id);
      issuedOn = actualMove.date;
      financeWarehouseId = actualMove.warehouseId ?? input.financeWarehouseId ?? null;

      const card = await readFinanceStockCard(ctx, input.financeStockItemId, actualMove.date.slice(0, 7));
      if (!card || !card.moves.some((m) => m.id === recorded.id)) throw stockMoveUnverified();
      const bookUnitCost = resolveCardMoveUnitCost(card, recorded.id);
      const converted = convertBookUnitCostToProjectCurrency(
        bookUnitCost,
        currency,
        bookCurrency,
        input.exchangeRate,
      );

      financeStockItemId = card.item.id;
      financeStockMoveId = recorded.id;
      itemCode = card.item.code ? sliceUtf16Safe(card.item.code.trim(), PROJECT_MATERIAL_ITEM_CODE_MAX) : null;
      itemName = sliceUtf16Safe(card.item.name.trim(), PROJECT_MATERIAL_ITEM_NAME_MAX);
      unit = sliceUtf16Safe(card.item.unit.trim(), PROJECT_MATERIAL_UNIT_MAX);
      unitCost = converted.unitCost;
      unitCostProvisional = card.provisional || bookUnitCost === null;
    }

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_material_issue')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        task_id: input.taskId ?? null,
        milestone_id: input.milestoneId ?? null,
        budget_line_id: input.budgetLineId ?? null,
        source_kind: sourceKind,
        finance_stock_item_id: financeStockItemId,
        finance_warehouse_id: financeWarehouseId,
        finance_stock_move_id: financeStockMoveId,
        finance_proposal_id: null,
        item_code: itemCode,
        item_name: itemName,
        unit,
        issued_on: issuedOn,
        quantity: quantityFixed,
        returned_quantity: '0',
        unit_cost: unitCost,
        unit_cost_provisional: unitCostProvisional,
        currency,
        status: 'issued',
        note,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const [rawRow, profiles, marginSummary] = await Promise.all([
      fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, inserted.id, false),
      memberProfilesMap(ctx.trx, [userId]),
      syncProjectCostAlertState(ctx, project),
    ]);
    const issue = hydrateMaterialIssues([rawRow!], profiles, true)[0]!;

    ctx.audit({
      projectId: project.id,
      issueId: issue.id,
      sourceKind: issue.sourceKind,
      itemCode: issue.itemCode,
      itemName: auditValue(PROJECT_MATERIAL_ISSUE, 'item_name', issue.itemName),
      unit: issue.unit,
      issuedOn: issue.issuedOn,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      unitCostProvisional: issue.unitCostProvisional,
      currency: issue.currency,
      financeStockItemId: issue.financeStockItemId,
      financeWarehouseId: issue.financeWarehouseId,
      financeStockMoveId: issue.financeStockMoveId,
      note: auditValue(PROJECT_MATERIAL_ISSUE, 'note', issue.note),
    });
    await ctx.emit('projects.material.issued', {
      projectId: project.id,
      issueId: issue.id,
      sourceKind: issue.sourceKind,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      netCostAmount: issue.netCostAmount,
      currency: issue.currency,
      financeStockMoveId: issue.financeStockMoveId,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.material.issued',
      sourceKind === 'finance_stock'
        ? 'Xuất kho vật tư từ Tài chính vào dự án'
        : 'Ghi nhận xuất vật tư vào dự án',
    );

    return { issue, marginSummary };
  },
});

export const projectMaterialLinkFinanceMove = defineCommand({
  name: 'projects.material.link_finance_move',
  input: zProjectMaterialLinkFinanceMoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', [
      'org_id',
      'project_id',
      'task_id',
      'milestone_id',
      'budget_line_id',
      'source_kind',
      'finance_stock_item_id',
      'finance_warehouse_id',
      'finance_stock_move_id',
      'finance_proposal_id',
      'item_code',
      'item_name',
      'unit',
      'issued_on',
      'quantity',
      'returned_quantity',
      'unit_cost',
      'unit_cost_provisional',
      'currency',
      'status',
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
  handler: async (ctx, input): Promise<ProjectMaterialIssueMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    if (input.taskId) {
      await assertTaskBelongsToProject(ctx.trx, ctx.orgId, project.id, input.taskId);
    }
    if (input.milestoneId) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (input.budgetLineId) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    const currency = project.budget_currency;
    const bookCurrency = await loadTenantBookCurrency(ctx.trx, ctx.orgId);
    convertBookUnitCostToProjectCurrency('0', currency, bookCurrency, input.exchangeRate);

    const existingLink = await ctx.trx
      .selectFrom('ludy_projects.project_material_issue')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('finance_stock_move_id', '=', input.financeStockMoveId)
      .limit(1)
      .executeTakeFirst();
    if (existingLink) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_ALREADY_LINKED',
        409,
        'Phát sinh xuất kho Tài chính này đã được liên kết với một dự án khác',
      );
    }

    const movesRes = await ctx.query<StockMove[]>('finance.stock_move.list', {
      itemId: input.financeStockItemId,
      limit: 500,
    });
    const moves = movesRes.status === 'ok' ? movesRes.value : [];
    const move = moves.find((m) => m.id === input.financeStockMoveId);
    if (!move) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_NOT_FOUND',
        404,
        'Không tìm thấy phát sinh kho này cho mặt hàng đã chọn',
      );
    }
    if (!money(move.quantity).isNegative()) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_NOT_OUTBOUND',
        422,
        'Chỉ có thể liên kết phát sinh xuất kho (số lượng âm) vào dự án',
      );
    }
    if (move.reversed) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_REVERSED',
        409,
        'Phát sinh xuất kho này đã bị đảo bên Tài chính nên không thể liên kết',
      );
    }
    if (move.isOpening || move.source !== 'manual') {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_INVALID_SOURCE',
        422,
        'Chỉ có thể liên kết phiếu xuất kho thủ công (không liên kết tồn đầu kỳ, hóa đơn bán hàng, chuyển kho hay bút toán đảo)',
      );
    }
    if (moves.some((m) => m.source === 'manual_return' && !m.reversed && m.returnOfMoveId === move.id)) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_MOVE_HAS_RETURN',
        409,
        'Phát sinh xuất kho này đã có hoàn nhập một phần bên Tài chính nên không thể liên kết nguyên phiếu',
      );
    }

    const card = await readFinanceStockCard(ctx, move.itemId, move.date.slice(0, 7));
    if (!card) {
      throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này trong kho Tài chính');
    }

    const bookUnitCost = resolveCardMoveUnitCost(card, move.id);
    const converted = convertBookUnitCostToProjectCurrency(
      bookUnitCost,
      currency,
      bookCurrency,
      input.exchangeRate,
    );
    const quantityFixed = money(move.quantity).abs().toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
    const note = normalizeOptionalText(input.note) ?? null;

    let insertedId: string;
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_projects.project_material_issue')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          task_id: input.taskId ?? null,
          milestone_id: input.milestoneId ?? null,
          budget_line_id: input.budgetLineId ?? null,
          source_kind: 'finance_stock',
          finance_stock_item_id: card.item.id,
          finance_warehouse_id: move.warehouseId ?? null,
          finance_stock_move_id: move.id,
          finance_proposal_id: null,
          item_code: card.item.code ? sliceUtf16Safe(card.item.code.trim(), PROJECT_MATERIAL_ITEM_CODE_MAX) : null,
          item_name: sliceUtf16Safe(card.item.name.trim(), PROJECT_MATERIAL_ITEM_NAME_MAX),
          unit: sliceUtf16Safe(card.item.unit.trim(), PROJECT_MATERIAL_UNIT_MAX),
          issued_on: move.date,
          quantity: quantityFixed,
          returned_quantity: '0',
          unit_cost: converted.unitCost,
          unit_cost_provisional: card.provisional || bookUnitCost === null,
          currency,
          status: 'issued',
          note,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      insertedId = inserted.id;
    } catch (error) {
      if (pgCode(error) === '23505') {
        throw new DomainError(
          'PROJECT_MATERIAL_FINANCE_MOVE_ALREADY_LINKED',
          409,
          'Phát sinh xuất kho Tài chính này đã được liên kết với một dự án khác',
        );
      }
      throw error;
    }

    const [rawRow, profiles, marginSummary] = await Promise.all([
      fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, insertedId, false),
      memberProfilesMap(ctx.trx, [userId]),
      syncProjectCostAlertState(ctx, project),
    ]);
    const issue = hydrateMaterialIssues([rawRow!], profiles, true)[0]!;

    ctx.audit({
      projectId: project.id,
      issueId: issue.id,
      sourceKind: 'finance_stock',
      linkedExistingMove: true,
      financeStockItemId: issue.financeStockItemId,
      financeWarehouseId: issue.financeWarehouseId,
      financeStockMoveId: issue.financeStockMoveId,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      unitCostProvisional: issue.unitCostProvisional,
      currency: issue.currency,
      note: auditValue(PROJECT_MATERIAL_ISSUE, 'note', issue.note),
    });
    await ctx.emit('projects.material.linked', {
      projectId: project.id,
      issueId: issue.id,
      financeStockMoveId: issue.financeStockMoveId,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      netCostAmount: issue.netCostAmount,
      currency: issue.currency,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.material.linked',
      'Liên kết phiếu xuất kho Tài chính vào dự án',
    );

    return { issue, marginSummary };
  },
});

export const projectMaterialUpdateManual = defineCommand({
  name: 'projects.material.update_manual',
  input: zProjectMaterialUpdateManualInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', [
      'task_id',
      'milestone_id',
      'budget_line_id',
      'item_code',
      'item_name',
      'unit',
      'issued_on',
      'quantity',
      'unit_cost',
      'status',
      'note',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialIssueMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, input.issueId, true);
    if (!existing) {
      throw new DomainError('PROJECT_MATERIAL_NOT_FOUND', 404, 'Không tìm thấy phiếu xuất vật tư này');
    }
    if (existing.source_kind !== 'manual') {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_LINKED_IMMUTABLE',
        409,
        'Phiếu xuất vật tư liên kết kho Tài chính không thể sửa trực tiếp; hãy ghi nhận hoàn nhập kho hoặc đồng bộ giá vốn',
      );
    }
    if (existing.status === 'voided') {
      throw new DomainError(
        'PROJECT_MATERIAL_VOIDED',
        409,
        'Phiếu xuất vật tư đã hủy nên không thể chỉnh sửa',
      );
    }

    if (input.taskId !== undefined && input.taskId !== null) {
      await assertTaskBelongsToProject(ctx.trx, ctx.orgId, project.id, input.taskId);
    }
    if (input.milestoneId !== undefined && input.milestoneId !== null) {
      await assertMilestoneBelongsToProject(ctx.trx, ctx.orgId, project.id, input.milestoneId);
    }
    if (
      input.budgetLineId !== undefined &&
      input.budgetLineId !== null &&
      input.budgetLineId !== existing.budget_line_id
    ) {
      await assertActiveBudgetLineBelongsToProject(ctx.trx, ctx.orgId, project.id, input.budgetLineId);
    }

    const nextQuantity =
      input.quantity !== undefined ? normalizePositiveQuantityInput(input.quantity) : existing.quantity;
    const returnedDec = money(existing.returned_quantity);
    const nextQtyDec = money(nextQuantity);
    if (nextQtyDec.lessThan(returnedDec)) {
      throw new DomainError(
        'PROJECT_MATERIAL_QUANTITY_BELOW_RETURNED',
        422,
        'Số lượng xuất không thể nhỏ hơn số lượng đã hoàn nhập',
      );
    }

    let nextStatus: ProjectMaterialStatusContract = existing.status as ProjectMaterialStatusContract;
    if (returnedDec.isZero()) {
      nextStatus = 'issued';
    } else if (returnedDec.equals(nextQtyDec)) {
      nextStatus = 'fully_returned';
    } else {
      nextStatus = 'partially_returned';
    }

    const nextUnitCost =
      input.unitCost !== undefined ? normalizeUnitCostInput(input.unitCost) : existing.unit_cost;
    const nextItemCode =
      input.itemCode !== undefined ? normalizeOptionalText(input.itemCode) ?? null : existing.item_code;
    const nextItemName =
      input.itemName !== undefined
        ? sliceUtf16Safe(input.itemName.trim(), PROJECT_MATERIAL_ITEM_NAME_MAX)
        : existing.item_name;
    const nextUnit =
      input.unit !== undefined
        ? sliceUtf16Safe(input.unit.trim(), PROJECT_MATERIAL_UNIT_MAX)
        : existing.unit;
    const nextIssuedOn = input.issuedOn ?? toDateString(existing.issued_on);
    if (input.issuedOn !== undefined && returnedDec.greaterThan(ZERO)) {
      const { rows: minReturnRows } = await sql<{ earliest_returned_on: string | null }>`
        SELECT MIN(pmr.returned_on)::text AS earliest_returned_on
        FROM ludy_projects.project_material_return pmr
        WHERE pmr.org_id = ${ctx.orgId}::uuid
          AND pmr.project_id = ${project.id}::uuid
          AND pmr.issue_id = ${existing.id}::uuid`.execute(ctx.trx);
      const earliestReturnedOn = minReturnRows[0]?.earliest_returned_on ?? null;
      if (earliestReturnedOn !== null && nextIssuedOn > earliestReturnedOn) {
        throw new DomainError(
          'PROJECT_MATERIAL_ISSUE_DATE_AFTER_RETURN',
          422,
          'Ngày xuất vật tư không thể sau ngày hoàn nhập đã ghi nhận',
        );
      }
    }
    const nextNote = input.note !== undefined ? normalizeOptionalText(input.note) ?? null : existing.note;

    await ctx.trx
      .updateTable('ludy_projects.project_material_issue')
      .set({
        task_id: input.taskId !== undefined ? input.taskId : existing.task_id,
        milestone_id: input.milestoneId !== undefined ? input.milestoneId : existing.milestone_id,
        budget_line_id:
          input.budgetLineId !== undefined ? input.budgetLineId : existing.budget_line_id,
        item_code: nextItemCode,
        item_name: nextItemName,
        unit: nextUnit,
        issued_on: nextIssuedOn,
        quantity: nextQuantity,
        unit_cost: nextUnitCost,
        status: nextStatus,
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [updatedRow, marginSummary] = await Promise.all([
      fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      syncProjectCostAlertState(ctx, project),
    ]);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const issue = hydrateMaterialIssues([updatedRow!], profiles, true)[0]!;

    ctx.audit({
      projectId: project.id,
      issueId: issue.id,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      status: issue.status,
      itemName: auditValue(PROJECT_MATERIAL_ISSUE, 'item_name', issue.itemName),
      note: auditValue(PROJECT_MATERIAL_ISSUE, 'note', issue.note),
    });
    await ctx.emit('projects.material.updated', {
      projectId: project.id,
      issueId: issue.id,
      quantity: issue.quantity,
      unitCost: issue.unitCost,
      netCostAmount: issue.netCostAmount,
      status: issue.status,
    });

    return { issue, marginSummary };
  },
});

export const projectMaterialReturn = defineCommand({
  name: 'projects.material.return',
  input: zProjectMaterialReturnInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: may invoke `ctx.run('finance.stock_move.record' | 'finance.stock_move.reverse')`.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialReturnResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, input.issueId, true);
    if (!existing) {
      throw new DomainError('PROJECT_MATERIAL_NOT_FOUND', 404, 'Không tìm thấy phiếu xuất vật tư này');
    }
    if (existing.status === 'voided') {
      throw new DomainError('PROJECT_MATERIAL_ALREADY_VOIDED', 409, 'Phiếu xuất vật tư này đã được hủy');
    }

    const issuedDec = money(existing.quantity);
    const returnedBeforeDec = money(existing.returned_quantity);
    const remainingDec = issuedDec.minus(returnedBeforeDec);
    if (remainingDec.lessThanOrEqualTo(ZERO)) {
      throw new DomainError(
        'PROJECT_MATERIAL_NOTHING_TO_RETURN',
        409,
        'Phiếu xuất vật tư này đã được hoàn nhập đủ số lượng',
      );
    }

    if (input.returnedOn < existing.issued_on) {
      throw new DomainError(
        'PROJECT_MATERIAL_RETURN_BEFORE_ISSUE',
        422,
        'Ngày hoàn nhập không thể trước ngày xuất vật tư',
      );
    }

    let returnQtyDec: InstanceType<typeof Decimal>;
    if (input.returnKind === 'void') {
      if (returnedBeforeDec.greaterThan(ZERO)) {
        throw new DomainError(
          'PROJECT_MATERIAL_CANNOT_VOID_AFTER_PARTIAL_RETURN',
          409,
          'Phiếu xuất đã có lần hoàn nhập một phần nên không thể hủy toàn bộ; hãy chọn Hoàn nhập phần còn lại',
        );
      }
      if (input.quantity !== undefined && !money(input.quantity).equals(remainingDec)) {
        throw new DomainError(
          'PROJECT_MATERIAL_INVALID_RETURN_QUANTITY',
          422,
          'Hủy phiếu xuất phải khớp đúng toàn bộ số lượng đã xuất',
        );
      }
      returnQtyDec = remainingDec;
    } else if (input.returnKind === 'full_return') {
      if (input.quantity !== undefined && !money(input.quantity).equals(remainingDec)) {
        throw new DomainError(
          'PROJECT_MATERIAL_INVALID_RETURN_QUANTITY',
          422,
          'Hoàn nhập toàn bộ phải khớp đúng số lượng còn lại',
        );
      }
      returnQtyDec = remainingDec;
    } else {
      if (input.quantity === undefined) {
        throw new DomainError(
          'PROJECT_MATERIAL_INVALID_RETURN_QUANTITY',
          422,
          'Vui lòng nhập số lượng vật tư hoàn nhập',
        );
      }
      returnQtyDec = money(normalizePositiveQuantityInput(input.quantity));
      if (returnQtyDec.greaterThan(remainingDec)) {
        throw new DomainError(
          'PROJECT_MATERIAL_RETURN_EXCEEDS_ISSUED',
          422,
          'Số lượng hoàn nhập vượt quá số lượng vật tư còn lại trên dự án',
        );
      }
    }

    const returnQtyFixed = returnQtyDec.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
    const returnQtyPlain = formatQuantityOutput(returnQtyFixed);
    const returnNote = normalizeOptionalText(input.returnNote) ?? null;

    const isOrgAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    if (existing.source_kind === 'finance_stock' && input.syncFinanceStock === true && !isOrgAdmin) {
      throw new DomainError(
        'PROJECT_MATERIAL_FINANCE_STOCK_FORBIDDEN',
        403,
        'Chỉ chủ sở hữu hoặc quản trị viên mới được ghi phát sinh hoàn nhập kho sang Tài chính',
      );
    }

    const financeOn = existing.source_kind === 'finance_stock' ? await isFinanceActive(ctx) : false;
    const shouldSyncFinance =
      existing.source_kind === 'finance_stock' &&
      financeOn &&
      isOrgAdmin &&
      input.syncFinanceStock !== false;

    // Look up the original Finance move before any stock write so we detect Finance-side reversals
    // (avoiding double-return inbound moves or 409 STOCK_MOVE_REVERSED on void) and inherit lotId.
    let origMove: StockMove | undefined;
    if (
      existing.source_kind === 'finance_stock' &&
      financeOn &&
      existing.finance_stock_item_id !== null &&
      existing.finance_stock_move_id !== null
    ) {
      try {
        origMove = await readFinanceStockMove(ctx, existing.finance_stock_item_id, existing.finance_stock_move_id);
      } catch (err) {
        if (
          !(
            err instanceof DomainError &&
            (err.status === 403 || err.status === 404 || err.code === 'STOCK_WAREHOUSE_ENTITY_MISMATCH')
          )
        ) {
          throw err;
        }
      }
    }
    const origMoveAlreadyReversed = origMove?.reversed === true;

    if (shouldSyncFinance && existing.finance_stock_move_id !== null && !origMove) {
      throw stockMoveUnverified();
    }

    let financeReturnMoveId: string | null = null;
    let returnedOn = input.returnedOn;
    if (shouldSyncFinance && !origMoveAlreadyReversed && existing.finance_stock_item_id !== null) {
      if (input.returnKind === 'void' && existing.finance_stock_move_id !== null) {
        const reason = sliceUtf16Safe(
          sanitizeFinanceText(returnNote ?? `Hủy xuất vật tư dự án ${project.name}`),
          500,
        );
        const reversed = await ctx.run<{ id: string }>('finance.stock_move.reverse', {
          moveId: existing.finance_stock_move_id,
          reason: reason.length > 0 ? reason : 'Hủy xuất vật tư dự án',
        });
        financeReturnMoveId = reversed.id;
      } else {
        const lotId = input.financeLotId ?? origMove?.lotId ?? null;
        const inbound = await ctx.run<{ id: string }>('finance.stock_move.record', {
          itemId: existing.finance_stock_item_id,
          date: input.returnedOn,
          quantity: returnQtyPlain,
          ...(existing.finance_warehouse_id ? { warehouseId: existing.finance_warehouse_id } : {}),
          ...(lotId ? { lotId } : {}),
          ...(existing.finance_stock_move_id ? { returnOfMoveId: existing.finance_stock_move_id } : {}),
        });
        financeReturnMoveId = inbound.id;
      }
      // Same as an issue: the return or void carries the date Finance really booked its move on.
      returnedOn = (await requireRecordedStockMove(ctx, existing.finance_stock_item_id, financeReturnMoveId)).date;
    }

    const financeMoveReversedByVoid = input.returnKind === 'void' && financeReturnMoveId !== null;
    const shouldReleaseFinanceMoveLink =
      input.returnKind === 'void' &&
      existing.finance_stock_move_id !== null &&
      !financeMoveReversedByVoid &&
      !origMoveAlreadyReversed;

    const nextReturnedDec = returnedBeforeDec.plus(returnQtyDec);
    const nextReturnedFixed = nextReturnedDec.toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6);
    const nextStatus: ProjectMaterialStatusContract =
      input.returnKind === 'void'
        ? 'voided'
        : nextReturnedDec.equals(issuedDec)
          ? 'fully_returned'
          : 'partially_returned';

    const insertedReturn = await ctx.trx
      .insertInto('ludy_projects.project_material_return')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        issue_id: existing.id,
        returned_on: returnedOn,
        quantity: returnQtyFixed,
        return_kind: input.returnKind,
        return_note: returnNote,
        finance_return_move_id: financeReturnMoveId,
        finance_return_proposal_id: null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'issue_id',
        'returned_on',
        'quantity',
        'return_kind',
        'return_note',
        'finance_return_move_id',
        'finance_return_proposal_id',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_projects.project_material_issue')
      .set({
        returned_quantity: nextReturnedFixed,
        status: nextStatus,
        ...(shouldReleaseFinanceMoveLink ? { finance_stock_move_id: null } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .execute();

    const [updatedRow, marginSummary] = await Promise.all([
      fetchMaterialIssueRowById(ctx.trx, ctx.orgId, project.id, existing.id, false),
      syncProjectCostAlertState(ctx, project),
    ]);
    const userIds = [userId, ...(updatedRow?.created_by ? [updatedRow.created_by] : [])];
    const profiles = await memberProfilesMap(ctx.trx, userIds);
    const issue = hydrateMaterialIssues([updatedRow!], profiles, true)[0]!;
    const materialReturn = hydrateMaterialReturns(
      [
        {
          id: insertedReturn.id,
          project_id: insertedReturn.project_id,
          issue_id: insertedReturn.issue_id,
          returned_on: insertedReturn.returned_on,
          quantity: insertedReturn.quantity,
          return_kind: insertedReturn.return_kind,
          return_note: insertedReturn.return_note,
          finance_return_move_id: insertedReturn.finance_return_move_id,
          finance_return_proposal_id: insertedReturn.finance_return_proposal_id,
          created_by: insertedReturn.created_by,
          created_at: insertedReturn.created_at,
          updated_at: insertedReturn.updated_at,
        },
      ],
      profiles,
    )[0]!;

    ctx.audit({
      projectId: project.id,
      issueId: issue.id,
      returnId: materialReturn.id,
      returnKind: materialReturn.returnKind,
      quantity: materialReturn.quantity,
      status: issue.status,
      financeSynced: financeReturnMoveId !== null,
      financeMoveAlreadyReversed: origMoveAlreadyReversed,
      releasedFinanceStockMoveId: shouldReleaseFinanceMoveLink ? existing.finance_stock_move_id : null,
      financeReturnMoveId,
      returnNote: auditValue(PROJECT_MATERIAL_RETURN, 'return_note', materialReturn.returnNote),
    });
    await ctx.emit('projects.material.returned', {
      projectId: project.id,
      issueId: issue.id,
      returnId: materialReturn.id,
      returnKind: materialReturn.returnKind,
      quantity: materialReturn.quantity,
      status: issue.status,
      financeSynced: financeReturnMoveId !== null,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.material.returned',
      input.returnKind === 'void'
        ? 'Hủy phiếu xuất vật tư dự án'
        : 'Hoàn nhập vật tư thừa từ dự án',
    );

    return {
      issue,
      materialReturn,
      financeSynced: financeReturnMoveId !== null,
      marginSummary,
    };
  },
});

export const projectMaterialSyncFinanceCosts = defineCommand({
  name: 'projects.material.sync_finance_costs',
  input: zProjectMaterialSyncFinanceCostsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_material_issue', [
      'issued_on',
      'unit_cost',
      'unit_cost_provisional',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project', [
      'cost_alert_tier',
      'margin_negative_alerted',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMaterialSyncFinanceCostsResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const bookCurrency = await loadTenantBookCurrency(ctx.trx, ctx.orgId);
    convertBookUnitCostToProjectCurrency('0', project.budget_currency, bookCurrency, input.exchangeRate);

    const byExplicitIds = input.issueIds !== undefined && input.issueIds.length > 0;
    const filterClause = byExplicitIds
      ? sql`pmi.id = ANY(${input.issueIds!}::uuid[])`
      : sql`pmi.unit_cost_provisional IS TRUE`;
    const cursorClause =
      !byExplicitIds && input.cursor !== undefined
        ? sql`AND (pmi.issued_on, pmi.id) > (${input.cursor.issuedOn}::date, ${input.cursor.id}::uuid)`
        : sql``;
    const fetchLimit = byExplicitIds ? PROJECT_MATERIAL_SYNC_MAX : PROJECT_MATERIAL_SYNC_MAX + 1;

    const { rows: fetchedRows } = await sql<{
      id: string;
      finance_stock_item_id: string | null;
      finance_stock_move_id: string | null;
      issued_on: string;
      unit_cost: string;
      unit_cost_provisional: boolean;
      currency: string;
    }>`
      SELECT
        pmi.id,
        pmi.finance_stock_item_id,
        pmi.finance_stock_move_id,
        pmi.issued_on::text AS issued_on,
        pmi.unit_cost::text AS unit_cost,
        pmi.unit_cost_provisional,
        pmi.currency
      FROM ludy_projects.project_material_issue pmi
      WHERE pmi.org_id = ${ctx.orgId}::uuid
        AND pmi.project_id = ${project.id}::uuid
        AND pmi.source_kind = 'finance_stock'
        AND pmi.status <> 'voided'
        AND pmi.finance_stock_item_id IS NOT NULL
        AND ${filterClause}
        ${cursorClause}
      ORDER BY pmi.issued_on ASC, pmi.id ASC
      LIMIT ${fetchLimit}
      FOR UPDATE OF pmi`.execute(ctx.trx);

    const hasMore = !byExplicitIds && fetchedRows.length > PROJECT_MATERIAL_SYNC_MAX;
    const targetRows = hasMore ? fetchedRows.slice(0, PROJECT_MATERIAL_SYNC_MAX) : fetchedRows;
    const lastProcessed = targetRows[targetRows.length - 1];
    const nextCursor =
      hasMore && lastProcessed !== undefined
        ? { issuedOn: lastProcessed.issued_on, id: lastProcessed.id }
        : null;

    const orNullWhenHidden = async <T>(read: Promise<T>): Promise<T | null> => {
      try {
        return await read;
      } catch (err) {
        if (err instanceof DomainError && (err.status === 403 || err.status === 404)) return null;
        throw err;
      }
    };
    const cardCache = new Map<string, StockCard | null>();
    const cachedCard = async (itemId: string, month: string): Promise<StockCard | null> => {
      const cacheKey = `${itemId}::${month}`;
      const cached = cardCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const card = await orNullWhenHidden(readFinanceStockCard(ctx, itemId, month));
      cardCache.set(cacheKey, card);
      return card;
    };
    // A linked move missing from the card of issued_on's month was booked in another month (rows written before
    // #11802 could keep the closed month): use its own date and month, or leave the row as it is when unverified.
    const costSourceOf = async (
      itemId: string,
      moveId: string | null,
      issuedOn: string,
    ): Promise<{ card: StockCard; issuedOn: string } | null> => {
      const card = await cachedCard(itemId, issuedOn.slice(0, 7));
      if (!card) return null;
      if (moveId === null || card.moves.some((m) => m.id === moveId)) return { card, issuedOn };
      const move = await orNullWhenHidden(readFinanceStockMove(ctx, itemId, moveId));
      const moveCard = move ? await cachedCard(itemId, move.date.slice(0, 7)) : null;
      return move && moveCard?.moves.some((m) => m.id === moveId) ? { card: moveCard, issuedOn: move.date } : null;
    };

    let updatedCount = 0;
    let finalizedCount = 0;
    let stillProvisionalCount = 0;

    for (const row of targetRows) {
      if (!row.finance_stock_item_id) continue;
      const source = await costSourceOf(row.finance_stock_item_id, row.finance_stock_move_id, row.issued_on);
      if (!source) {
        if (row.unit_cost_provisional) stillProvisionalCount += 1;
        continue;
      }
      const { card, issuedOn } = source;
      const bookUnitCost = resolveCardMoveUnitCost(card, row.finance_stock_move_id);
      if (bookUnitCost === null) {
        if (row.unit_cost_provisional) stillProvisionalCount += 1;
        continue;
      }

      const converted = convertBookUnitCostToProjectCurrency(
        bookUnitCost,
        row.currency as ProjectBudgetCurrency,
        bookCurrency,
        input.exchangeRate,
      );
      const nextProvisional = card.provisional;
      const prevUnitCost = formatCostDecimalOutput(row.unit_cost) ?? '0.0000';

      if (
        converted.unitCost !== prevUnitCost ||
        nextProvisional !== row.unit_cost_provisional ||
        issuedOn !== row.issued_on
      ) {
        await ctx.trx
          .updateTable('ludy_projects.project_material_issue')
          .set({
            issued_on: issuedOn,
            unit_cost: converted.unitCost,
            unit_cost_provisional: nextProvisional,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', row.id)
          .execute();
        updatedCount += 1;
        if (row.unit_cost_provisional && !nextProvisional) {
          finalizedCount += 1;
        }
      }
      if (nextProvisional) {
        stillProvisionalCount += 1;
      }
    }

    const [{ rows: remainingRows }, marginSummary] = await Promise.all([
      sql<{ cnt: number }>`
        SELECT pg_catalog.count(*)::int AS cnt
        FROM ludy_projects.project_material_issue pmi
        WHERE pmi.org_id = ${ctx.orgId}::uuid
          AND pmi.project_id = ${project.id}::uuid
          AND pmi.source_kind = 'finance_stock'
          AND pmi.status <> 'voided'
          AND pmi.finance_stock_item_id IS NOT NULL
          AND pmi.unit_cost_provisional IS TRUE`.execute(ctx.trx),
      syncProjectCostAlertState(ctx, project),
    ]);
    const remainingProvisionalCount = Number(remainingRows[0]?.cnt ?? 0);

    ctx.audit({
      projectId: project.id,
      checkedCount: targetRows.length,
      processedCount: targetRows.length,
      updatedCount,
      finalizedCount,
      stillProvisionalCount,
      hasMore,
      remainingProvisionalCount,
    });
    if (updatedCount > 0) {
      await ctx.emit('projects.material.costs_synced', {
        projectId: project.id,
        checkedCount: targetRows.length,
        updatedCount,
        finalizedCount,
        stillProvisionalCount,
      });
    }

    return {
      projectId: project.id,
      checkedCount: targetRows.length,
      processedCount: targetRows.length,
      updatedCount,
      finalizedCount,
      stillProvisionalCount,
      hasMore,
      nextCursor,
      remainingProvisionalCount,
      marginSummary,
    };
  },
});

export const projectMaterialQueries = [
  projectMaterialList,
  projectMaterialGet,
  projectMaterialFinanceCatalog,
];

export const projectMaterialCommands = [
  projectMaterialIssue,
  projectMaterialLinkFinanceMove,
  projectMaterialUpdateManual,
  projectMaterialReturn,
  projectMaterialSyncFinanceCosts,
];
