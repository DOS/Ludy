// SPDX-License-Identifier: AGPL-3.0-only
// Opening stock on hand when the books begin (#6762):
// - finance.stock.opening.record (owners and admins; R2, internal, human user actor only, audited): writes opening stock moves
//   (`source_type = 'manual'`, `is_opening = true`, `amount = quantity * unitCost`) with ZERO journal entries (the opening balance
//   entry already holds account 15x). Allowed once per legal entity before any other stock move exists for those items.
// - finance.stock.opening.check (every role reads): compares opening stock value per stock account against the active opening
//   balance entry's net debit on stock accounts (15x), returning any difference as a non-blocking reconciliation summary.
import { sql } from 'kysely';
import {
  zStockOpeningCheckInput,
  zStockOpeningRecordInput,
  type StockOpeningCheck,
  type StockOpeningRecordResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { OPENING_BALANCE_SOURCE } from './domain/opening-balance.ts';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { openingLineValue, reconcileOpeningStock } from './domain/stock-opening.ts';
import { plainQuantity } from './domain/stock.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, dateLabel } from './period-lock.ts';
import { writeStockMovesBatch } from './stock.ts';
import { validateLotForItem } from './stock-lot.ts';
import { loadWarehouseForRead, readDefaultWarehouseId, resolveWarehouseId } from './stock-warehouse.ts';

const POSTERS: readonly MemberRole[] = ['owner', 'admin'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgMessage = (error: unknown) => String((error as { message?: unknown } | null)?.message ?? '');

const plain = (value: { toFixed(): string }): string => {
  const text = value.toFixed();
  return text === '-0' ? '0' : text;
};

export const stockOpeningRecord = defineCommand({
  name: 'finance.stock.opening.record',
  input: zStockOpeningRecordInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: POSTERS,
  handler: async (ctx, input): Promise<StockOpeningRecordResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới ghi nhận được tồn kho đầu kỳ');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    // Serialize against other stock moves, counts, closes, and concurrent opening stock calls for this entity.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, legalEntityId)}, 0))`.execute(ctx.trx);

    if (input.openingDate > (await databaseToday(ctx.trx))) {
      throw new DomainError('STOCK_OPENING_FUTURE', 422, 'Ngày tồn kho đầu kỳ không được ở trong tương lai');
    }

    const { rows: closedPeriods } = await sql<{ one: number }>`
      SELECT 1 AS one
      FROM ludy_finance.stock_period p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.period_month >= pg_catalog.date_trunc('month', ${input.openingDate}::date)::date
      LIMIT 1`.execute(ctx.trx);
    if (closedPeriods[0]) {
      throw new DomainError(
        'STOCK_OPENING_CLOSED',
        409,
        `Tháng của ngày ${dateLabel(input.openingDate)} đã đóng sổ kho nên không nhập tồn đầu kỳ được`,
      );
    }

    const warehouseId = await resolveWarehouseId(ctx, legalEntityId, input.warehouseId);
    const defaultWarehouseId = await readDefaultWarehouseId(ctx, legalEntityId);
    const targetWarehouseId = warehouseId ?? defaultWarehouseId;

    // Allowed once per (legal entity, effective warehouse), where legacy NULL resolves to the entity's default warehouse.
    const { rows: existingOpening } = await sql<{ one: number }>`
      SELECT 1 AS one
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.is_opening = true
        AND COALESCE(m.warehouse_id, ${defaultWarehouseId}::uuid) IS NOT DISTINCT FROM ${targetWarehouseId}::uuid
      LIMIT 1`.execute(ctx.trx);
    if (existingOpening[0]) {
      throw new DomainError('STOCK_OPENING_ALREADY_RECORDED', 409, 'Pháp nhân hoặc kho này đã ghi nhận tồn kho đầu kỳ rồi');
    }

    // Reject duplicate itemIds in the same request.
    const seen = new Set<string>();
    const itemIds: string[] = [];
    for (const line of input.lines) {
      const id = line.itemId.toLowerCase();
      if (seen.has(id)) {
        throw new DomainError('STOCK_OPENING_DUPLICATE_ITEM', 422, 'Mỗi mặt hàng chỉ được xuất hiện một lần trong tồn kho đầu kỳ');
      }
      seen.add(id);
      itemIds.push(line.itemId);
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id', 'code', 'active', 'track_lots'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', itemIds)
      .execute();
    const byId = new Map(items.map((item) => [item.id.toLowerCase(), item]));

    const resolvedLots = new Map<number, string | null>();
    for (let index = 0; index < input.lines.length; index += 1) {
      const line = input.lines[index]!;
      const item = byId.get(line.itemId.toLowerCase());
      if (!item) {
        throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
      }
      if (item.legal_entity_id !== legalEntityId) {
        throw new DomainError('STOCK_OPENING_ITEM_ENTITY', 422, `Mặt hàng ${item.code} thuộc pháp nhân khác`);
      }
      if (!item.active) {
        throw new DomainError('STOCK_OPENING_ITEM_INACTIVE', 409, `Mặt hàng ${item.code} đã ngừng sử dụng`);
      }
      resolvedLots.set(index, await validateLotForItem(ctx, item, line.lotId));
    }

    // Refuse if any of the items already has prior stock moves in this effective warehouse.
    const { rows: priorMoves } = await sql<{ item_id: string }>`
      SELECT m.item_id::text AS item_id
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.item_id = ANY (${itemIds}::uuid[])
        AND COALESCE(m.warehouse_id, ${defaultWarehouseId}::uuid) IS NOT DISTINCT FROM ${targetWarehouseId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const priorMove = priorMoves[0];
    if (priorMove) {
      const item = byId.get(priorMove.item_id.toLowerCase());
      throw new DomainError(
        'STOCK_OPENING_ITEM_HAS_MOVES',
        409,
        item ? `Mặt hàng ${item.code} đã có phát sinh kho nên không thể nhập tồn đầu kỳ` : 'Mặt hàng đã có phát sinh kho nên không thể nhập tồn đầu kỳ',
      );
    }

    // Compute values and validate every line produces a positive amount before writing.
    const prepared: Array<{ itemId: string; lotId: string | null; quantity: string; amount: string }> = [];
    let total = money(0);
    for (let index = 0; index < input.lines.length; index += 1) {
      const line = input.lines[index]!;
      const quantity = plainQuantity(line.quantity);
      const amount = openingLineValue(quantity, line.unitCost);
      if (!money(amount).greaterThan(0)) {
        throw new DomainError('STOCK_OPENING_VALUE_ZERO', 422, 'Giá trị tồn đầu kỳ của mỗi mặt hàng phải lớn hơn 0');
      }
      total = total.plus(money(amount));
      prepared.push({ itemId: line.itemId, lotId: resolvedLots.get(index) ?? null, quantity, amount });
    }

    try {
      await writeStockMovesBatch(
        ctx,
        prepared.map((row) => ({
          itemId: row.itemId,
          date: input.openingDate,
          quantity: row.quantity,
          warehouseId,
          lotId: row.lotId,
          source: { type: 'manual', opening: true, amount: row.amount },
        })),
      );
    } catch (error) {
      if (pgCode(error) === '23505') {
        throw new DomainError('STOCK_OPENING_ALREADY_RECORDED', 409, 'Pháp nhân hoặc kho này đã ghi nhận tồn kho đầu kỳ rồi');
      }
      if (pgCode(error) === '23514' && pgMessage(error).includes('STOCK_OPENING_ITEM_HAS_MOVES')) {
        throw new DomainError('STOCK_OPENING_ITEM_HAS_MOVES', 409, 'Mặt hàng đã có phát sinh kho nên không thể nhập tồn đầu kỳ');
      }
      throw error;
    }

    const totalValue = plain(total);
    ctx.audit({
      legalEntityId,
      ...(warehouseId ? { warehouseId } : {}),
      openingDate: input.openingDate,
      items: prepared.length,
      totalValue,
    });
    return {
      legalEntityId,
      openingDate: input.openingDate,
      items: prepared.length,
      totalValue,
    };
  },
});

export const stockOpeningCheck = defineQuery({
  name: 'finance.stock.opening.check',
  input: zStockOpeningCheckInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockOpeningCheck> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const wh = input.warehouseId ? await loadWarehouseForRead(ctx, input.warehouseId, legalEntityId) : null;

    // 1. Aggregate recorded opening stock moves per stock account for this entity (or selected warehouse).
    const { rows: stockRows } = await sql<{
      stock_account: string;
      stock_value: string;
      item_count: number;
      opening_date: string | null;
    }>`
      SELECT i.stock_account,
             coalesce(pg_catalog.sum(m.amount), 0)::text AS stock_value,
             pg_catalog.count(*)::int AS item_count,
             pg_catalog.min(m.move_date)::text AS opening_date
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.stock_item i ON i.org_id = m.org_id AND i.id = m.item_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.is_opening = true
        ${wh ? (wh.isDefault ? sql`AND (m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)` : sql`AND m.warehouse_id = ${wh.id}::uuid`) : sql``}
      GROUP BY i.stock_account
      ORDER BY i.stock_account`.execute(ctx.trx);

    const stockByAccount = new Map<string, string>();
    let itemCount = 0;
    let totalStock = money(0);
    let openingDate: string | null = null;
    for (const r of stockRows) {
      const value = plain(money(r.stock_value));
      stockByAccount.set(r.stock_account, value);
      itemCount += Number(r.item_count);
      totalStock = totalStock.plus(money(value));
      if (r.opening_date !== null && (openingDate === null || r.opening_date < openingDate)) {
        openingDate = r.opening_date;
      }
    }

    // 2. Find the active (non-reversed) opening balance journal entry for this entity.
    const openingEntry = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as e')
      .select(['e.id', 'e.entry_date'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.legal_entity_id', '=', legalEntityId)
      .where('e.source_type', '=', OPENING_BALANCE_SOURCE)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('ludy_finance.journal_entry as r')
              .select('r.id')
              .whereRef('r.org_id', '=', 'e.org_id')
              .whereRef('r.reverses_entry_id', '=', 'e.id'),
          ),
        ),
      )
      .orderBy('e.entry_date')
      .orderBy('e.id')
      .executeTakeFirst();

    const openingBalanceByAccount = new Map<string, string>();
    if (openingEntry) {
      const { rows: balanceRows } = await sql<{ account_code: string; net_debit: string }>`
        SELECT l.account_code,
               coalesce(pg_catalog.sum(l.debit - l.credit), 0)::text AS net_debit
        FROM ludy_finance.journal_line l
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.entry_id = ${openingEntry.id}::uuid
          AND ${prefixConditionSql(sql.ref('l.account_code'), '15')}
        GROUP BY l.account_code
        ORDER BY l.account_code`.execute(ctx.trx);
      for (const r of balanceRows) {
        const net = money(r.net_debit);
        if (!net.isZero() || stockByAccount.has(r.account_code)) {
          openingBalanceByAccount.set(r.account_code, plain(net));
        }
      }
    }

    return {
      legalEntityId,
      recorded: itemCount > 0,
      openingDate,
      itemCount,
      totalStockValue: plain(totalStock),
      openingBalanceDate: openingEntry?.entry_date ?? null,
      hasOpeningBalance: openingEntry !== undefined,
      accounts: reconcileOpeningStock(stockByAccount, openingBalanceByAccount),
    };
  },
});

export const stockOpeningCommands = [stockOpeningRecord];
export const stockOpeningQueries = [stockOpeningCheck];
