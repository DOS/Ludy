// SPDX-License-Identifier: AGPL-3.0-only
// Inter-warehouse stock transfers (#7041, Refs #2525, #2499; Build 14c):
// - finance.stock_transfer.list / .get (every role, read-only): list and inspect transfers with lines and slip metadata.
// - finance.stock_transfer.create (owners, admins, members; R1): create a draft transfer between two active warehouses of one legal entity.
// - finance.stock_transfer.confirm (owners, admins, members; R2): atomically verify source balance, confirm transfer, and insert paired out/in stock_move rows under stockMoveLockKey with zero GL entry.
// - finance.stock_transfer.cancel (owners, admins, members; R1): cancel a draft transfer.
// - finance.stock_transfer.reverse (owners, admins; R2): reverse a confirmed transfer via paired reversal moves with a mandatory audit reason.
// - finance.stock_transfer.suggest_source (every role, read-only): deterministic surplus/shortage rebalancing pairs across active warehouses.
import { sql } from 'kysely';
import { money } from '@ludy/l10n-vn';
import {
  STOCK_TRANSFER_SUGGEST_MAX,
  zStockTransferCreateInput,
  zStockTransferIdInput,
  zStockTransferListInput,
  zStockTransferReverseInput,
  zStockTransferSuggestInput,
  type StockTransfer,
  type StockTransferLine,
  type StockTransferSuggestSource,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { oppositeQuantity, plainQuantity } from './domain/stock.ts';
import { planStockRebalancing, type ItemWarehouseBalances } from './domain/stock-transfer.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { writeStockMovesBatch, type StockMoveWrite } from './stock.ts';
import { validateLotForItem } from './stock-lot.ts';
import { resolveWarehouseId } from './stock-warehouse.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgMessage = (error: unknown) => String((error as { message?: unknown } | null)?.message ?? '');

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

async function lockEntityStock(ctx: CommandContext, legalEntityId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, legalEntityId)}, 0))`.execute(ctx.trx);
}

async function assertDateNotClosed(ctx: Ctx, legalEntityId: string, date: string): Promise<void> {
  const { rows } = await sql<{ closed: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.stock_period p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.period_month >= pg_catalog.date_trunc('month', ${date}::date)::date
    ) AS closed`.execute(ctx.trx);
  if (rows[0]?.closed) {
    throw new DomainError('STOCK_TRANSFER_CLOSED', 409, 'Tháng của ngày chuyển kho đã đóng sổ kho nên không thể thực hiện');
  }
}

async function nextTransferNo(ctx: CommandContext, legalEntityId: string, transferDate: string): Promise<string> {
  const year = transferDate.slice(0, 4);
  const prefix = `CK-${year}-`;
  const { rows } = await sql<{ max_seq: number | null }>`
    SELECT pg_catalog.max(
      CASE
        WHEN transfer_no ~ ${`^CK-${year}-[0-9]{1,9}$`} THEN substring(transfer_no FROM '[0-9]{1,9}$')::int
        ELSE NULL
      END
    ) AS max_seq
    FROM ludy_finance.stock_transfer
    WHERE org_id = ${ctx.orgId}::uuid
      AND legal_entity_id = ${legalEntityId}::uuid
      AND transfer_no LIKE ${`${prefix}%`}`.execute(ctx.trx);
  const seq = Number(rows[0]?.max_seq ?? 0) + 1;
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

async function warehouseBalancesForItems(
  ctx: Ctx,
  legalEntityId: string,
  warehouseId: string,
  isDefaultWarehouse: boolean,
  itemIds: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (itemIds.length === 0) return map;
  const { rows } = await sql<{ item_id: string; on_hand: string }>`
    SELECT m.item_id::text AS item_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
    FROM ludy_finance.stock_move m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND m.legal_entity_id = ${legalEntityId}::uuid
      AND m.item_id = ANY (${[...itemIds]}::uuid[])
      AND (${isDefaultWarehouse}::boolean AND (m.warehouse_id = ${warehouseId}::uuid OR m.warehouse_id IS NULL)
           OR (NOT ${isDefaultWarehouse}::boolean AND m.warehouse_id = ${warehouseId}::uuid))
    GROUP BY m.item_id`.execute(ctx.trx);
  for (const r of rows) map.set(r.item_id, plainQuantity(r.on_hand));
  return map;
}

interface TransferHeaderRow {
  id: string;
  legal_entity_id: string;
  legal_entity_name: string;
  legal_entity_tax_code: string | null;
  transfer_no: string;
  transfer_date: string;
  from_warehouse_id: string;
  from_warehouse_code: string;
  from_warehouse_name: string;
  from_warehouse_address: string | null;
  to_warehouse_id: string;
  to_warehouse_code: string;
  to_warehouse_name: string;
  to_warehouse_address: string | null;
  status: 'draft' | 'confirmed' | 'cancelled';
  note: string | null;
  created_at: Date | string;
  confirmed_at: Date | string | null;
  reversed: boolean;
}

async function loadTransfersWithLines(
  ctx: Ctx,
  filter: { transferId?: string; legalEntityId?: string; status?: 'draft' | 'confirmed' | 'cancelled'; limit?: number },
): Promise<StockTransfer[]> {
  const { rows: headers } = await sql<TransferHeaderRow>`
    SELECT
      t.id::text AS id,
      t.legal_entity_id::text AS legal_entity_id,
      le.name AS legal_entity_name,
      le.tax_code AS legal_entity_tax_code,
      t.transfer_no,
      t.transfer_date::text AS transfer_date,
      t.from_warehouse_id::text AS from_warehouse_id,
      fw.code AS from_warehouse_code,
      fw.name AS from_warehouse_name,
      fw.address AS from_warehouse_address,
      t.to_warehouse_id::text AS to_warehouse_id,
      tw.code AS to_warehouse_code,
      tw.name AS to_warehouse_name,
      tw.address AS to_warehouse_address,
      t.status,
      t.note,
      t.created_at,
      t.confirmed_at,
      EXISTS (
        SELECT 1
        FROM ludy_finance.stock_transfer_line tl
        JOIN ludy_finance.stock_move m ON m.org_id = tl.org_id AND m.transfer_line_id = tl.id AND m.source_type = 'transfer'
        JOIN ludy_finance.stock_move r ON r.org_id = m.org_id AND r.reverses_move_id = m.id
        WHERE tl.org_id = t.org_id AND tl.transfer_id = t.id
      ) AS reversed
    FROM ludy_finance.stock_transfer t
    JOIN ludy_kernel.legal_entity le ON le.org_id = t.org_id AND le.id = t.legal_entity_id
    JOIN ludy_finance.stock_warehouse fw ON fw.org_id = t.org_id AND fw.id = t.from_warehouse_id
    JOIN ludy_finance.stock_warehouse tw ON tw.org_id = t.org_id AND tw.id = t.to_warehouse_id
    WHERE t.org_id = ${ctx.orgId}::uuid
      AND (${filter.transferId ?? null}::uuid IS NULL OR t.id = ${filter.transferId ?? null}::uuid)
      AND (${filter.legalEntityId ?? null}::uuid IS NULL OR t.legal_entity_id = ${filter.legalEntityId ?? null}::uuid)
      AND (${filter.status ?? null}::text IS NULL OR t.status = ${filter.status ?? null}::text)
    ORDER BY t.transfer_date DESC, t.id DESC
    LIMIT ${filter.limit ?? 50}`.execute(ctx.trx);

  if (headers.length === 0) return [];

  const transferIds = headers.map((h) => h.id);
  const { rows: lineRows } = await sql<{
    id: string;
    transfer_id: string;
    line_no: number;
    item_id: string;
    lot_id: string | null;
    lot_code: string | null;
    expiry_date: string | null;
    code: string;
    name: string;
    unit: string;
    quantity: string;
  }>`
    SELECT
      tl.id::text AS id,
      tl.transfer_id::text AS transfer_id,
      tl.line_no,
      tl.item_id::text AS item_id,
      tl.lot_id::text AS lot_id,
      lot.lot_code AS lot_code,
      lot.expiry_date::text AS expiry_date,
      i.code,
      i.name,
      i.unit,
      tl.quantity::text AS quantity
    FROM ludy_finance.stock_transfer_line tl
    JOIN ludy_finance.stock_item i ON i.org_id = tl.org_id AND i.id = tl.item_id
    LEFT JOIN ludy_finance.stock_lot lot ON lot.org_id = tl.org_id AND lot.id = tl.lot_id
    WHERE tl.org_id = ${ctx.orgId}::uuid
      AND tl.transfer_id = ANY (${transferIds}::uuid[])
    ORDER BY tl.transfer_id, tl.line_no ASC`.execute(ctx.trx);

  const linesByTransfer = new Map<string, StockTransferLine[]>();
  for (const r of lineRows) {
    const line: StockTransferLine = {
      id: r.id,
      lineNo: r.line_no,
      itemId: r.item_id,
      lotId: r.lot_id,
      lotCode: r.lot_code,
      expiryDate: r.expiry_date ? r.expiry_date.slice(0, 10) : null,
      code: r.code,
      name: r.name,
      unit: r.unit,
      quantity: plainQuantity(r.quantity),
    };
    const bucket = linesByTransfer.get(r.transfer_id);
    if (bucket) bucket.push(line);
    else linesByTransfer.set(r.transfer_id, [line]);
  }

  return headers.map((h) => ({
    id: h.id,
    legalEntityId: h.legal_entity_id,
    legalEntityName: h.legal_entity_name,
    legalEntityTaxCode: h.legal_entity_tax_code,
    transferNo: h.transfer_no,
    transferDate: h.transfer_date,
    fromWarehouseId: h.from_warehouse_id,
    fromWarehouseCode: h.from_warehouse_code,
    fromWarehouseName: h.from_warehouse_name,
    fromWarehouseAddress: h.from_warehouse_address,
    toWarehouseId: h.to_warehouse_id,
    toWarehouseCode: h.to_warehouse_code,
    toWarehouseName: h.to_warehouse_name,
    toWarehouseAddress: h.to_warehouse_address,
    status: h.status,
    note: h.note,
    reversed: Boolean(h.reversed),
    createdAt: new Date(h.created_at).toISOString(),
    confirmedAt: h.confirmed_at ? new Date(h.confirmed_at).toISOString() : null,
    lines: linesByTransfer.get(h.id) ?? [],
  }));
}

export const stockTransferList = defineQuery({
  name: 'finance.stock_transfer.list',
  input: zStockTransferListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockTransfer[]> =>
    loadTransfersWithLines(ctx, {
      ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.status ? { status: input.status } : {}),
      limit: input.limit ?? 50,
    }),
});

export const stockTransferGet = defineQuery({
  name: 'finance.stock_transfer.get',
  input: zStockTransferIdInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockTransfer> => {
    const list = await loadTransfersWithLines(ctx, { transferId: input.transferId, limit: 1 });
    const found = list[0];
    if (!found) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');
    return found;
  },
});

export const stockTransferCreate = defineCommand({
  name: 'finance.stock_transfer.create',
  input: zStockTransferCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<{ id: string; transferNo: string }> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.fromWarehouseId === input.toWarehouseId) {
      throw new DomainError('STOCK_TRANSFER_SAME_WAREHOUSE', 422, 'Kho xuất và kho nhập phải khác nhau');
    }
    await resolveWarehouseId(ctx, legalEntityId, input.fromWarehouseId);
    await resolveWarehouseId(ctx, legalEntityId, input.toWarehouseId);

    const seenKeys = new Set<string>();
    const uniqueItemIds = new Set<string>();
    for (const line of input.lines) {
      const key = `${line.itemId}:${line.lotId ?? ''}`;
      if (seenKeys.has(key)) {
        throw new DomainError('STOCK_TRANSFER_DUPLICATE_ITEM', 409, 'Mỗi mặt hàng (hoặc mỗi lô hàng) chỉ xuất hiện một dòng trong cùng phiếu chuyển kho');
      }
      seenKeys.add(key);
      uniqueItemIds.add(line.itemId);
    }

    const itemIds = [...uniqueItemIds];
    const items = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id', 'active', 'track_lots'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', itemIds)
      .execute();
    const byItem = new Map(items.map((i) => [i.id, i]));
    const validatedLines: Array<{ itemId: string; lotId: string | null; quantity: string }> = [];
    for (const line of input.lines) {
      const item = byItem.get(line.itemId);
      if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
      if (item.legal_entity_id !== legalEntityId) {
        throw new DomainError('STOCK_TRANSFER_ITEM_ENTITY', 422, 'Mặt hàng và phiếu chuyển kho thuộc hai pháp nhân khác nhau');
      }
      if (!item.active) {
        throw new DomainError('STOCK_TRANSFER_ITEM_INACTIVE', 409, 'Mặt hàng này đã ngừng sử dụng');
      }
      const lotId = await validateLotForItem(ctx, item, line.lotId);
      validatedLines.push({ itemId: line.itemId, lotId, quantity: plainQuantity(line.quantity) });
    }

    await lockEntityStock(ctx, legalEntityId);
    await assertDateNotClosed(ctx, legalEntityId, input.transferDate);

    const transferNo = input.transferNo ?? (await nextTransferNo(ctx, legalEntityId, input.transferDate));
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const note = input.note?.trim() ? input.note.trim() : null;

    let transferId: string;
    try {
      const row = await ctx.trx
        .insertInto('ludy_finance.stock_transfer')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          transfer_no: transferNo,
          transfer_date: input.transferDate,
          from_warehouse_id: input.fromWarehouseId,
          to_warehouse_id: input.toWarehouseId,
          status: 'draft',
          note,
          created_by: userId,
          confirmed_by: null,
          confirmed_at: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      transferId = row.id;
    } catch (error) {
      if (pgCode(error) === '23505') {
        throw new DomainError('STOCK_TRANSFER_NO_EXISTS', 409, 'Số phiếu chuyển kho này đã tồn tại');
      }
      if (pgCode(error) === '23514' && pgMessage(error).includes('STOCK_TRANSFER_CLOSED')) {
        throw new DomainError('STOCK_TRANSFER_CLOSED', 409, 'Tháng của ngày chuyển kho đã đóng sổ kho nên không thể tạo phiếu');
      }
      throw error;
    }

    await ctx.trx
      .insertInto('ludy_finance.stock_transfer_line')
      .values(
        validatedLines.map((line, index) => ({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          transfer_id: transferId,
          line_no: index + 1,
          item_id: line.itemId,
          lot_id: line.lotId,
          quantity: line.quantity,
        })),
      )
      .execute();

    ctx.audit({ transferId, legalEntityId, transferNo, lineCount: input.lines.length });
    return { id: transferId, transferNo };
  },
});

export const stockTransferConfirm = defineCommand({
  name: 'finance.stock_transfer.confirm',
  input: zStockTransferIdInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'finance.stock_transfer', id: input.transferId }),
  handler: async (ctx, input): Promise<{ id: string; moves: number }> => {
    const initial = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.transferId)
      .executeTakeFirst();
    if (!initial) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');

    await lockEntityStock(ctx, initial.legal_entity_id);
    const header = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer')
      .select(['id', 'legal_entity_id', 'transfer_date', 'from_warehouse_id', 'to_warehouse_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', initial.id)
      .forUpdate()
      .executeTakeFirst();
    if (!header) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');
    if (header.status !== 'draft') {
      throw new DomainError('STOCK_TRANSFER_NOT_DRAFT', 409, 'Chỉ có thể xác nhận phiếu chuyển kho ở trạng thái nháp');
    }

    const transferDate = typeof header.transfer_date === 'string' ? header.transfer_date : new Date(header.transfer_date).toISOString().slice(0, 10);
    await assertDateNotClosed(ctx, header.legal_entity_id, transferDate);

    const warehouses = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'is_default', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [header.from_warehouse_id, header.to_warehouse_id])
      .execute();
    const fromWh = warehouses.find((w) => w.id === header.from_warehouse_id);
    const toWh = warehouses.find((w) => w.id === header.to_warehouse_id);
    if (!fromWh || !toWh || !fromWh.active || !toWh.active) {
      throw new DomainError('STOCK_WAREHOUSE_INACTIVE', 409, 'Kho nguồn hoặc kho đích đã ngừng sử dụng');
    }

    const lines = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer_line')
      .select(['id', 'line_no', 'item_id', 'lot_id', 'quantity'])
      .where('org_id', '=', ctx.orgId)
      .where('transfer_id', '=', header.id)
      .orderBy('line_no', 'asc')
      .execute();
    if (lines.length === 0) {
      throw new DomainError('STOCK_TRANSFER_EMPTY', 422, 'Phiếu chuyển kho không có dòng hàng hóa nào');
    }

    const balances = await warehouseBalancesForItems(
      ctx,
      header.legal_entity_id,
      fromWh.id,
      fromWh.is_default,
      lines.map((l) => l.item_id),
    );
    const lotIds = [...new Set(lines.map((l) => l.lot_id).filter((id): id is string => id !== null))];
    const lotBalances = new Map<string, string>();
    if (lotIds.length > 0) {
      const { rows: lotRows } = await sql<{ lot_id: string; on_hand: string }>`
        SELECT m.lot_id::text AS lot_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
        FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${header.legal_entity_id}::uuid
          AND m.lot_id = ANY (${lotIds}::uuid[])
          AND (${fromWh.is_default}::boolean AND (m.warehouse_id = ${fromWh.id}::uuid OR m.warehouse_id IS NULL)
               OR (NOT ${fromWh.is_default}::boolean AND m.warehouse_id = ${fromWh.id}::uuid))
        GROUP BY m.lot_id`.execute(ctx.trx);
      for (const r of lotRows) lotBalances.set(r.lot_id, plainQuantity(r.on_hand));
    }
    for (const line of lines) {
      const available = money(line.lot_id ? (lotBalances.get(line.lot_id) ?? '0') : (balances.get(line.item_id) ?? '0'));
      const requested = money(line.quantity);
      if (available.lessThan(requested)) {
        throw new DomainError(
          'STOCK_TRANSFER_INSUFFICIENT_STOCK',
          409,
          'Kho nguồn không đủ hàng tồn để xác nhận phiếu chuyển kho này',
          { itemId: line.item_id, available: plainQuantity(available.toFixed()), requested: plainQuantity(requested.toFixed()) },
        );
      }
    }

    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    try {
      await ctx.trx
        .updateTable('ludy_finance.stock_transfer')
        .set({ status: 'confirmed', confirmed_by: userId, confirmed_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', header.id)
        .execute();
    } catch (error) {
      if (pgCode(error) === '23514' && pgMessage(error).includes('STOCK_TRANSFER_CLOSED')) {
        throw new DomainError('STOCK_TRANSFER_CLOSED', 409, 'Tháng của ngày chuyển kho đã đóng sổ kho nên không thể xác nhận');
      }
      throw error;
    }

    // Write paired out (-qty) and in (+qty) moves in the same transaction; zero GL entry under entity-wide 156 costing.
    const pairedMoves: StockMoveWrite[] = [];
    for (const line of lines) {
      const qty = plainQuantity(line.quantity);
      pairedMoves.push(
        {
          itemId: line.item_id,
          date: transferDate,
          quantity: oppositeQuantity(qty),
          warehouseId: header.from_warehouse_id,
          lotId: line.lot_id,
          source: { type: 'transfer', transferLineId: line.id, side: 'out' },
        },
        {
          itemId: line.item_id,
          date: transferDate,
          quantity: qty,
          warehouseId: header.to_warehouse_id,
          lotId: line.lot_id,
          source: { type: 'transfer', transferLineId: line.id, side: 'in' },
        },
      );
    }
    await writeStockMovesBatch(ctx, pairedMoves);

    const moves = lines.length * 2;
    ctx.audit({ transferId: header.id, legalEntityId: header.legal_entity_id, moves });
    return { id: header.id, moves };
  },
});

export const stockTransferCancel = defineCommand({
  name: 'finance.stock_transfer.cancel',
  input: zStockTransferIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'finance.stock_transfer', id: input.transferId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const header = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer')
      .select(['id', 'legal_entity_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.transferId)
      .forUpdate()
      .executeTakeFirst();
    if (!header) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');
    if (header.status !== 'draft') {
      throw new DomainError('STOCK_TRANSFER_NOT_DRAFT', 409, 'Chỉ có thể hủy phiếu chuyển kho ở trạng thái nháp');
    }

    await ctx.trx
      .updateTable('ludy_finance.stock_transfer')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', header.id)
      .execute();

    ctx.audit({ transferId: header.id, legalEntityId: header.legal_entity_id });
    return { id: header.id };
  },
});

export const stockTransferReverse = defineCommand({
  name: 'finance.stock_transfer.reverse',
  input: zStockTransferReverseInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'finance.stock_transfer', id: input.transferId }),
  handler: async (ctx, input): Promise<{ id: string; moves: number }> => {
    const initial = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.transferId)
      .executeTakeFirst();
    if (!initial) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');

    await lockEntityStock(ctx, initial.legal_entity_id);
    const header = await ctx.trx
      .selectFrom('ludy_finance.stock_transfer')
      .select(['id', 'legal_entity_id', 'transfer_date', 'from_warehouse_id', 'to_warehouse_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', initial.id)
      .forUpdate()
      .executeTakeFirst();
    if (!header) throw new DomainError('STOCK_TRANSFER_NOT_FOUND', 404, 'Không tìm thấy phiếu chuyển kho này');
    if (header.status !== 'confirmed') {
      throw new DomainError('STOCK_TRANSFER_NOT_CONFIRMED', 409, 'Chỉ có thể đảo phiếu chuyển kho đã xác nhận');
    }

    const { rows: transferMoves } = await sql<{
      id: string;
      item_id: string;
      warehouse_id: string | null;
      lot_id: string | null;
      move_date: string;
      quantity: string;
      transfer_side: 'out' | 'in';
      already_reversed: boolean;
    }>`
      SELECT
        m.id::text AS id,
        m.item_id::text AS item_id,
        m.warehouse_id::text AS warehouse_id,
        m.lot_id::text AS lot_id,
        m.move_date::text AS move_date,
        m.quantity::text AS quantity,
        m.transfer_side,
        EXISTS (
          SELECT 1
          FROM ludy_finance.stock_move r
          WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id
        ) AS already_reversed
      FROM ludy_finance.stock_transfer_line tl
      JOIN ludy_finance.stock_move m ON m.org_id = tl.org_id AND m.transfer_line_id = tl.id AND m.source_type = 'transfer'
      WHERE tl.org_id = ${ctx.orgId}::uuid
        AND tl.transfer_id = ${header.id}::uuid
      ORDER BY tl.line_no ASC, m.transfer_side ASC`.execute(ctx.trx);

    if (transferMoves.length === 0) {
      throw new DomainError('STOCK_TRANSFER_NOT_CONFIRMED', 409, 'Phiếu chuyển kho này chưa có phát sinh kho để đảo');
    }
    if (transferMoves.some((m) => m.already_reversed)) {
      throw new DomainError('STOCK_TRANSFER_ALREADY_REVERSED', 409, 'Phiếu chuyển kho này đã được đảo trước đó');
    }

    // Verify destination warehouse still has enough stock to reverse the incoming side.
    const toWh = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', header.to_warehouse_id)
      .executeTakeFirstOrThrow();
    const inMoves = transferMoves.filter((m) => m.transfer_side === 'in');
    const destBalances = await warehouseBalancesForItems(
      ctx,
      header.legal_entity_id,
      toWh.id,
      toWh.is_default,
      inMoves.map((m) => m.item_id),
    );
    for (const m of inMoves) {
      const available = money(destBalances.get(m.item_id) ?? '0');
      const needed = money(m.quantity);
      if (available.lessThan(needed)) {
        throw new DomainError(
          'STOCK_TRANSFER_REVERSE_INSUFFICIENT_STOCK',
          409,
          'Kho đích không còn đủ hàng tồn để đảo phiếu chuyển kho này',
          { itemId: m.item_id, available: plainQuantity(available.toFixed()), requested: plainQuantity(needed.toFixed()) },
        );
      }
    }

    const today = await databaseToday(ctx.trx);
    await assertDateNotClosed(ctx, header.legal_entity_id, today);

    await writeStockMovesBatch(
      ctx,
      transferMoves.map((m) => ({
        itemId: m.item_id,
        date: today,
        quantity: oppositeQuantity(m.quantity),
        warehouseId: m.warehouse_id,
        lotId: m.lot_id,
        source: { type: 'reversal', reversesMoveId: m.id },
      })),
    );

    ctx.audit({ transferId: header.id, legalEntityId: header.legal_entity_id, moves: transferMoves.length, reasonLength: input.reason.length });
    return { id: header.id, moves: transferMoves.length };
  },
});

export const stockTransferSuggestSource = defineQuery({
  name: 'finance.stock_transfer.suggest_source',
  input: zStockTransferSuggestInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockTransferSuggestSource> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const warehouses = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'code', 'name', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .orderBy('is_default', 'desc')
      .orderBy('code', 'asc')
      .execute();

    if (warehouses.length < 2) {
      return { legalEntityId, activeWarehouseCount: warehouses.length, suggestions: [] };
    }

    const defaultWh = warehouses.find((w) => w.is_default) ?? warehouses[0]!;
    const items = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'code', 'name', 'unit'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .orderBy('code', 'asc')
      .execute();

    if (items.length === 0) {
      return { legalEntityId, activeWarehouseCount: warehouses.length, suggestions: [] };
    }

    const itemIds = items.map((i) => i.id);
    const activeWhIds = warehouses.map((w) => w.id);
    const { rows: balanceRows } = await sql<{ item_id: string; warehouse_id: string | null; on_hand: string }>`
      SELECT
        m.item_id::text AS item_id,
        m.warehouse_id::text AS warehouse_id,
        COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.item_id = ANY (${itemIds}::uuid[])
        AND (m.warehouse_id IS NULL OR m.warehouse_id = ANY (${activeWhIds}::uuid[]))
      GROUP BY m.item_id, m.warehouse_id`.execute(ctx.trx);

    const byItemWh = new Map<string, string>();
    for (const r of balanceRows) {
      const whId = r.warehouse_id ?? defaultWh.id;
      const key = `${r.item_id}:${whId}`;
      const prev = byItemWh.get(key);
      byItemWh.set(key, plainQuantity(prev ? money(prev).plus(r.on_hand).toFixed() : r.on_hand));
    }

    const inputs: ItemWarehouseBalances[] = items.map((item) => ({
      itemId: item.id,
      itemCode: item.code,
      itemName: item.name,
      unit: item.unit,
      balances: warehouses.map((w) => ({
        warehouseId: w.id,
        warehouseCode: w.code,
        warehouseName: w.name,
        onHand: byItemWh.get(`${item.id}:${w.id}`) ?? '0',
      })),
    }));

    const suggestions = planStockRebalancing(inputs, input.limit ?? STOCK_TRANSFER_SUGGEST_MAX);
    return { legalEntityId, activeWarehouseCount: warehouses.length, suggestions };
  },
});

export const stockTransferCommands = [stockTransferCreate, stockTransferConfirm, stockTransferCancel, stockTransferReverse];
export const stockTransferQueries = [stockTransferList, stockTransferGet, stockTransferSuggestSource];
