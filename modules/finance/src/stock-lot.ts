// SPDX-License-Identifier: AGPL-3.0-only
// Optional lot and expiry tracking, FEFO pick planning, and expiry warnings (#7042, Refs #2525, #2499; Build 14d):
// - finance.stock_lot.list (every role): lists lots and current on-hand balance (optionally scoped to a warehouse).
// - finance.stock_lot.save (owners, admins, members; R1, audited): creates or updates lot metadata (manufacture/expiry date, note, active).
// - finance.stock_lot.fefo_plan (every role): deterministic FEFO allocation excluding expired lots by default.
// - finance.stock_lot.expiring (every role): deterministic list of expired and expiring-soon lots with positive on-hand balance.
import { sql } from 'kysely';
import { money } from '@ludy/l10n-vn';
import {
  STOCK_EXPIRING_MAX,
  zStockLotExpiringInput,
  zStockLotFefoPlanInput,
  zStockLotListInput,
  zStockLotSaveInput,
  type StockLot,
  type StockLotExpiringResult,
  type StockLotExpiringRow,
  type StockLotFefoPlan,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { plainQuantity } from './domain/stock.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { addDaysIsoDate, daysBetweenIsoDates, planFefo } from './stock-lot-fefo.ts';
import { readStockExpiryWarnDays } from './stock-settings.ts';
import { loadWarehouseForRead } from './stock-warehouse.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

const isoDate = (value: Date | string | null): string | null => {
  if (value === null) return null;
  return typeof value === 'string' ? value.slice(0, 10) : new Date(value).toISOString().slice(0, 10);
};

// Validates lotId against item.track_lots and composite ownership (org, legal entity, item).
export async function validateLotForItem(
  ctx: Ctx,
  item: { id: string; legal_entity_id: string; track_lots: boolean },
  lotId: string | null | undefined,
): Promise<string | null> {
  if (!item.track_lots) {
    if (lotId) {
      throw new DomainError('STOCK_LOT_NOT_TRACKED', 409, 'Mặt hàng này chưa bật theo dõi lô và hạn sử dụng');
    }
    return null;
  }
  if (!lotId) {
    throw new DomainError('STOCK_LOT_REQUIRED', 422, 'Mặt hàng đang bật theo dõi lô nên cần chọn mã lô hàng');
  }
  const lot = await ctx.trx
    .selectFrom('ludy_finance.stock_lot')
    .select(['id', 'legal_entity_id', 'item_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', lotId)
    .executeTakeFirst();
  if (!lot) {
    throw new DomainError('STOCK_LOT_NOT_FOUND', 404, 'Không tìm thấy lô hàng này');
  }
  if (lot.item_id !== item.id || lot.legal_entity_id !== item.legal_entity_id) {
    throw new DomainError('STOCK_LOT_ITEM_MISMATCH', 422, 'Lô hàng này không thuộc mặt hàng hoặc pháp nhân đang chọn');
  }
  return lot.id;
}

export const stockLotList = defineQuery({
  name: 'finance.stock_lot.list',
  input: zStockLotListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockLot[]> => {
    const legalEntityId = input.legalEntityId ? await resolveLegalEntity(ctx, input.legalEntityId) : null;
    let wh: { id: string; isDefault: boolean } | null = null;
    if (input.warehouseId) {
      const entityForWh = legalEntityId ?? (await resolveLegalEntity(ctx, undefined));
      wh = await loadWarehouseForRead(ctx, input.warehouseId, entityForWh);
    }

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      item_id: string;
      item_code: string;
      item_name: string;
      unit: string;
      lot_code: string;
      manufacture_date: string | null;
      expiry_date: string | null;
      note: string | null;
      active: boolean;
      created_at: Date | string;
    }>`
      SELECT
        l.id::text AS id,
        l.legal_entity_id::text AS legal_entity_id,
        l.item_id::text AS item_id,
        i.code AS item_code,
        i.name AS item_name,
        i.unit AS unit,
        l.lot_code,
        l.manufacture_date::text AS manufacture_date,
        l.expiry_date::text AS expiry_date,
        l.note,
        l.active,
        l.created_at
      FROM ludy_finance.stock_lot l
      JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND (${legalEntityId}::uuid IS NULL OR l.legal_entity_id = ${legalEntityId}::uuid)
        AND (${input.itemId ?? null}::uuid IS NULL OR l.item_id = ${input.itemId ?? null}::uuid)
        AND (${input.includeInactive === true}::boolean OR l.active = true)
      ORDER BY l.expiry_date ASC NULLS LAST, l.created_at ASC, l.id ASC`.execute(ctx.trx);

    if (rows.length === 0) return [];

    const lotIds = rows.map((r) => r.id);
    const { rows: balances } = await sql<{ lot_id: string; on_hand: string }>`
      SELECT m.lot_id::text AS lot_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.lot_id = ANY (${lotIds}::uuid[])
        ${
          wh
            ? wh.isDefault
              ? sql`AND (m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)`
              : sql`AND m.warehouse_id = ${wh.id}::uuid`
            : sql``
        }
      GROUP BY m.lot_id`.execute(ctx.trx);

    const byLot = new Map<string, string>();
    for (const b of balances) byLot.set(b.lot_id, plainQuantity(b.on_hand));

    const out: StockLot[] = [];
    for (const r of rows) {
      const onHand = byLot.get(r.id) ?? '0';
      if (input.onlyPositive && !money(onHand).greaterThan(0)) continue;
      out.push({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        itemId: r.item_id,
        itemCode: r.item_code,
        itemName: r.item_name,
        unit: r.unit,
        lotCode: r.lot_code,
        manufactureDate: isoDate(r.manufacture_date),
        expiryDate: isoDate(r.expiry_date),
        note: r.note,
        active: r.active,
        onHand,
        createdAt: new Date(r.created_at).toISOString(),
      });
    }
    return out;
  },
});

export const stockLotSave = defineCommand({
  name: 'finance.stock_lot.save',
  input: zStockLotSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => (input.lotId ? { type: 'finance.stock_lot', id: input.lotId } : null),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const manufactureDate = input.manufactureDate ?? null;
    const expiryDate = input.expiryDate ?? null;
    if (manufactureDate !== null && expiryDate !== null && expiryDate < manufactureDate) {
      throw new DomainError('STOCK_LOT_DATES_INVALID', 422, 'Hạn sử dụng phải lớn hơn hoặc bằng ngày sản xuất');
    }

    const item = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id', 'active', 'track_lots'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');

    const note = input.note?.trim() ? input.note.trim() : null;
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;

    if (!input.lotId) {
      if (!item.active) throw new DomainError('STOCK_ITEM_INACTIVE', 409, 'Mặt hàng này đã ngừng sử dụng');
      if (!item.track_lots) {
        throw new DomainError('STOCK_LOT_NOT_TRACKED', 409, 'Hãy bật theo dõi lô và hạn sử dụng cho mặt hàng này trước khi tạo lô');
      }
      try {
        const row = await ctx.trx
          .insertInto('ludy_finance.stock_lot')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: item.legal_entity_id,
            item_id: item.id,
            lot_code: input.lotCode,
            manufacture_date: manufactureDate,
            expiry_date: expiryDate,
            note,
            active: input.active ?? true,
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        ctx.audit({
          lotId: row.id,
          itemId: item.id,
          legalEntityId: item.legal_entity_id,
          created: true,
          active: input.active ?? true,
          hasExpiry: expiryDate !== null,
          noteLength: note ? note.length : 0,
        });
        return { id: row.id };
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new DomainError('STOCK_LOT_CODE_EXISTS', 409, 'Mã lô này đã tồn tại cho mặt hàng đang chọn');
        }
        throw error;
      }
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.stock_lot')
      .select(['id', 'legal_entity_id', 'item_id', 'lot_code', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.lotId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('STOCK_LOT_NOT_FOUND', 404, 'Không tìm thấy lô hàng này');
    if (existing.item_id !== item.id) {
      throw new DomainError('STOCK_LOT_ITEM_MISMATCH', 422, 'Không thể chuyển lô hàng sang mặt hàng khác');
    }
    if (input.lotCode !== existing.lot_code) {
      throw new DomainError('STOCK_LOT_CODE_FIXED', 422, 'Mã lô không đổi được sau khi đã tạo');
    }

    const nextActive = input.active ?? existing.active;
    await ctx.trx
      .updateTable('ludy_finance.stock_lot')
      .set({
        manufacture_date: manufactureDate,
        expiry_date: expiryDate,
        note,
        active: nextActive,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      lotId: existing.id,
      itemId: existing.item_id,
      legalEntityId: existing.legal_entity_id,
      created: false,
      active: nextActive,
      hasExpiry: expiryDate !== null,
      noteLength: note ? note.length : 0,
    });
    return { id: existing.id };
  },
});

export const stockLotFefoPlan = defineQuery({
  name: 'finance.stock_lot.fefo_plan',
  input: zStockLotFefoPlanInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockLotFefoPlan> => {
    const item = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'legal_entity_id', 'track_lots'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
    if (!item.track_lots) {
      throw new DomainError('STOCK_LOT_NOT_TRACKED', 409, 'Mặt hàng này chưa bật theo dõi lô và hạn sử dụng');
    }

    const wh = input.warehouseId ? await loadWarehouseForRead(ctx, input.warehouseId, item.legal_entity_id) : null;
    const asOfDate = input.asOfDate ?? (await databaseToday(ctx.trx));

    const { rows: lotRows } = await sql<{
      id: string;
      lot_code: string;
      expiry_date: string | null;
      created_at: Date | string;
    }>`
      SELECT l.id::text AS id, l.lot_code, l.expiry_date::text AS expiry_date, l.created_at
      FROM ludy_finance.stock_lot l
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${item.legal_entity_id}::uuid
        AND l.item_id = ${item.id}::uuid
        AND l.active = true
      ORDER BY l.expiry_date ASC NULLS LAST, l.created_at ASC, l.id ASC`.execute(ctx.trx);

    const byLot = new Map<string, string>();
    if (lotRows.length > 0) {
      const lotIds = lotRows.map((l) => l.id);
      const { rows: balances } = await sql<{ lot_id: string; on_hand: string }>`
        SELECT m.lot_id::text AS lot_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
        FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${item.legal_entity_id}::uuid
          AND m.item_id = ${item.id}::uuid
          AND m.lot_id = ANY (${lotIds}::uuid[])
          ${
            wh
              ? wh.isDefault
                ? sql`AND (m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)`
                : sql`AND m.warehouse_id = ${wh.id}::uuid`
              : sql``
          }
        GROUP BY m.lot_id`.execute(ctx.trx);
      for (const b of balances) byLot.set(b.lot_id, plainQuantity(b.on_hand));
    }

    const plan = planFefo({
      requested: input.quantity,
      asOfDate,
      ...(input.includeExpired ? { includeExpired: true } : {}),
      lots: lotRows.map((l) => ({
        lotId: l.id,
        lotCode: l.lot_code,
        expiryDate: isoDate(l.expiry_date),
        createdAt: new Date(l.created_at).toISOString(),
        onHand: byLot.get(l.id) ?? '0',
      })),
    });

    return {
      itemId: item.id,
      warehouseId: wh?.id ?? null,
      asOfDate,
      requested: plan.requested,
      allocations: plan.allocations,
      shortfall: plan.shortfall,
      expiredLots: plan.expiredLots,
    };
  },
});

export const stockLotExpiring = defineQuery({
  name: 'finance.stock_lot.expiring',
  input: zStockLotExpiringInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockLotExpiringResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const wh = input.warehouseId ? await loadWarehouseForRead(ctx, input.warehouseId, legalEntityId) : null;
    const warnDays = input.warnDays ?? (await readStockExpiryWarnDays(ctx));
    const asOfDate = input.asOfDate ?? (await databaseToday(ctx.trx));
    const cutoffDate = addDaysIsoDate(asOfDate, warnDays);
    const limit = input.limit ?? STOCK_EXPIRING_MAX;

    const { rows: candidateRows } = await sql<{
      lot_id: string;
      legal_entity_id: string;
      item_id: string;
      item_code: string;
      item_name: string;
      unit: string;
      lot_code: string;
      expiry_date: string;
    }>`
      SELECT
        l.id::text AS lot_id,
        l.legal_entity_id::text AS legal_entity_id,
        l.item_id::text AS item_id,
        i.code AS item_code,
        i.name AS item_name,
        i.unit AS unit,
        l.lot_code,
        l.expiry_date::text AS expiry_date
      FROM ludy_finance.stock_lot l
      JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${legalEntityId}::uuid
        AND l.active = true
        AND i.active = true
        AND i.track_lots = true
        AND l.expiry_date IS NOT NULL
        AND l.expiry_date <= ${cutoffDate}::date
      ORDER BY l.expiry_date ASC, l.lot_code ASC, l.id ASC`.execute(ctx.trx);

    if (candidateRows.length === 0) {
      return { legalEntityId, asOfDate, warnDays, expiredCount: 0, expiringCount: 0, lots: [] };
    }

    const lotIds = candidateRows.map((r) => r.lot_id);
    const { rows: balanceRows } = await sql<{ lot_id: string; on_hand: string }>`
      SELECT m.lot_id::text AS lot_id, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS on_hand
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.lot_id = ANY (${lotIds}::uuid[])
        ${
          wh
            ? wh.isDefault
              ? sql`AND (m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)`
              : sql`AND m.warehouse_id = ${wh.id}::uuid`
            : sql``
        }
      GROUP BY m.lot_id`.execute(ctx.trx);

    const byLot = new Map<string, string>();
    for (const b of balanceRows) byLot.set(b.lot_id, plainQuantity(b.on_hand));

    let expiredCount = 0;
    let expiringCount = 0;
    const lots: StockLotExpiringRow[] = [];

    for (const r of candidateRows) {
      const onHand = byLot.get(r.lot_id) ?? '0';
      if (!money(onHand).greaterThan(0)) continue;
      const expiry = isoDate(r.expiry_date) as string;
      const daysLeft = daysBetweenIsoDates(asOfDate, expiry);
      const status: 'expired' | 'expiring' = daysLeft < 0 ? 'expired' : 'expiring';
      if (status === 'expired') expiredCount += 1;
      else expiringCount += 1;
      if (lots.length < limit) {
        lots.push({
          lotId: r.lot_id,
          legalEntityId: r.legal_entity_id,
          itemId: r.item_id,
          itemCode: r.item_code,
          itemName: r.item_name,
          unit: r.unit,
          lotCode: r.lot_code,
          expiryDate: expiry,
          daysLeft,
          status,
          onHand,
        });
      }
    }

    return {
      legalEntityId,
      asOfDate,
      warnDays,
      expiredCount,
      expiringCount,
      lots,
    };
  },
});

export const stockLotCommands = [stockLotSave];
export const stockLotQueries = [stockLotList, stockLotFefoPlan, stockLotExpiring];
