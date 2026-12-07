// SPDX-License-Identifier: AGPL-3.0-only
// Multiple warehouses per legal entity (#7040, Refs #2525, #2499; Build 14b):
// - finance.stock_warehouse.list (every role, read-only): returns persisted warehouses for a legal entity, or a single virtual default
//   (KHO-CHINH / Kho chính, persisted: false) when none exist yet so 1-warehouse SMEs need zero setup.
// - finance.stock_warehouse.save (owners and admins; R1): auto-seeds KHO-CHINH if absent, creates or updates a warehouse.
// - finance.stock_warehouse.set_active (owners and admins; R1): deactivates/reactivates a non-default warehouse; refuses deactivating
//   the default warehouse (STOCK_WAREHOUSE_DEFAULT_PROTECTED) or a warehouse with non-zero on-hand stock (STOCK_WAREHOUSE_HAS_STOCK).
// - finance.stock_warehouse.set_default (owners and admins; R1): atomically switches is_default under stockMoveLockKey; refuses inactive.
import { sql } from 'kysely';
import {
  DEFAULT_STOCK_WAREHOUSE_CODE,
  DEFAULT_STOCK_WAREHOUSE_NAME,
  zStockWarehouseListInput,
  zStockWarehouseSave,
  zStockWarehouseSetActive,
  zStockWarehouseSetDefault,
  type StockWarehouseListResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export interface StockWarehouseRef {
  id: string;
  legalEntityId: string;
  code: string;
  name: string;
  isDefault: boolean;
  active: boolean;
}

async function lockEntityWarehouses(ctx: CommandContext, legalEntityId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, legalEntityId)}, 0))`.execute(ctx.trx);
}

/** Ensures the legal entity has a persisted default warehouse (KHO-CHINH / Kho chính), idempotently under stockMoveLockKey. */
export async function ensureDefaultWarehouse(ctx: CommandContext, legalEntityId: string): Promise<StockWarehouseRef> {
  await lockEntityWarehouses(ctx, legalEntityId);
  const existing = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select(['id', 'legal_entity_id', 'code', 'name', 'is_default', 'active'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  if (existing) {
    return {
      id: existing.id,
      legalEntityId: existing.legal_entity_id,
      code: existing.code,
      name: existing.name,
      isDefault: existing.is_default,
      active: existing.active,
    };
  }
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  await sql`
    INSERT INTO ludy_finance.stock_warehouse (org_id, legal_entity_id, code, name, is_default, active, created_by)
    VALUES (${ctx.orgId}::uuid, ${legalEntityId}::uuid, ${DEFAULT_STOCK_WAREHOUSE_CODE}, ${DEFAULT_STOCK_WAREHOUSE_NAME}, true, true, ${userId}::uuid)
    ON CONFLICT DO NOTHING`.execute(ctx.trx);
  const seeded = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select(['id', 'legal_entity_id', 'code', 'name', 'is_default', 'active'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirstOrThrow();
  return {
    id: seeded.id,
    legalEntityId: seeded.legal_entity_id,
    code: seeded.code,
    name: seeded.name,
    isDefault: seeded.is_default,
    active: seeded.active,
  };
}

/** Validates an explicit warehouseId for a write: must exist in (orgId, legalEntityId) and be active. Returns null when omitted. */
export async function resolveWarehouseId(
  ctx: Ctx,
  legalEntityId: string,
  warehouseId: string | null | undefined,
): Promise<string | null> {
  if (warehouseId === null || warehouseId === undefined) return null;
  const row = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select(['id', 'legal_entity_id', 'active'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', warehouseId)
    .executeTakeFirst();
  if (!row) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');
  if (row.legal_entity_id !== legalEntityId) {
    throw new DomainError('STOCK_WAREHOUSE_ENTITY_MISMATCH', 422, 'Kho hàng và chứng từ thuộc hai pháp nhân khác nhau');
  }
  if (!row.active) throw new DomainError('STOCK_WAREHOUSE_INACTIVE', 409, 'Kho hàng này đã ngừng sử dụng');
  return row.id;
}

/** Loads a warehouse for a read filter (report, card, move list, count preview). Inactive warehouses remain readable for historical reports. */
export async function loadWarehouseForRead(
  ctx: Ctx,
  warehouseId: string,
  legalEntityId?: string | undefined,
): Promise<StockWarehouseRef> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select(['id', 'legal_entity_id', 'code', 'name', 'is_default', 'active'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', warehouseId)
    .executeTakeFirst();
  if (!row) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');
  if (legalEntityId !== undefined && row.legal_entity_id !== legalEntityId) {
    throw new DomainError('STOCK_WAREHOUSE_ENTITY_MISMATCH', 422, 'Kho hàng và pháp nhân đang chọn không khớp nhau');
  }
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    code: row.code,
    name: row.name,
    isDefault: row.is_default,
    active: row.active,
  };
}

/** Returns the persisted default warehouse id for a legal entity, or null when no warehouse row has been seeded yet. */
export async function readDefaultWarehouseId(ctx: Ctx, legalEntityId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.stock_warehouse')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  return row?.id ?? null;
}

export const stockWarehouseList = defineQuery({
  name: 'finance.stock_warehouse.list',
  input: zStockWarehouseListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockWarehouseListResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const allRows = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id', 'code', 'name', 'address', 'is_default', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('is_default', 'desc')
      .orderBy('code', 'asc')
      .execute();

    if (allRows.length === 0) {
      return {
        legalEntityId,
        defaultWarehouseId: null,
        warehouses: [
          {
            id: null,
            legalEntityId,
            code: DEFAULT_STOCK_WAREHOUSE_CODE,
            name: DEFAULT_STOCK_WAREHOUSE_NAME,
            address: null,
            isDefault: true,
            active: true,
            persisted: false,
          },
        ],
      };
    }

    const defaultRow = allRows.find((r) => r.is_default) ?? null;
    const filtered = input.includeInactive ? allRows : allRows.filter((r) => r.active);
    return {
      legalEntityId,
      defaultWarehouseId: defaultRow?.id ?? null,
      warehouses: filtered.map((r) => ({
        id: r.id,
        legalEntityId: r.legal_entity_id,
        code: r.code,
        name: r.name,
        address: r.address,
        isDefault: r.is_default,
        active: r.active,
        persisted: true,
      })),
    };
  },
});

export const stockWarehouseSave = defineCommand({
  name: 'finance.stock_warehouse.save',
  input: zStockWarehouseSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => (input.warehouseId ? { type: 'finance.stock_warehouse', id: input.warehouseId } : null),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const address = input.address?.trim() ? input.address.trim() : null;

    if (!input.warehouseId) {
      const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
      await ensureDefaultWarehouse(ctx, legalEntityId);
      try {
        const row = await ctx.trx
          .insertInto('ludy_finance.stock_warehouse')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: legalEntityId,
            code: input.code,
            name: input.name,
            address,
            is_default: false,
            active: true,
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        ctx.audit({ warehouseId: row.id, legalEntityId, created: true });
        return { id: row.id };
      } catch (error) {
        if (pgCode(error) === '23505') {
          throw new DomainError('STOCK_WAREHOUSE_CODE_EXISTS', 409, 'Mã kho này đã tồn tại trong pháp nhân này');
        }
        throw error;
      }
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.warehouseId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');
    if (input.legalEntityId !== undefined && input.legalEntityId !== existing.legal_entity_id) {
      throw new DomainError('STOCK_WAREHOUSE_ENTITY_MISMATCH', 422, 'Kho hàng thuộc về một pháp nhân và không đổi sang pháp nhân khác được');
    }

    try {
      await ctx.trx
        .updateTable('ludy_finance.stock_warehouse')
        .set({
          code: input.code,
          name: input.name,
          address,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      if (pgCode(error) === '23505') {
        throw new DomainError('STOCK_WAREHOUSE_CODE_EXISTS', 409, 'Mã kho này đã tồn tại trong pháp nhân này');
      }
      throw error;
    }

    ctx.audit({ warehouseId: existing.id, legalEntityId: existing.legal_entity_id, created: false });
    return { id: existing.id };
  },
});

export const stockWarehouseSetActive = defineCommand({
  name: 'finance.stock_warehouse.set_active',
  input: zStockWarehouseSetActive,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'finance.stock_warehouse', id: input.warehouseId }),
  handler: async (ctx, input): Promise<{ active: boolean }> => {
    const initial = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.warehouseId)
      .executeTakeFirst();
    if (!initial) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');

    await lockEntityWarehouses(ctx, initial.legal_entity_id);
    const row = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id', 'is_default', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', initial.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');

    if (!input.active) {
      if (row.is_default) {
        throw new DomainError(
          'STOCK_WAREHOUSE_DEFAULT_PROTECTED',
          409,
          'Không thể ngừng sử dụng kho mặc định; hãy chọn kho mặc định khác trước',
        );
      }
      const defaultId = await readDefaultWarehouseId(ctx, row.legal_entity_id);
      const { rows: nonZero } = await sql<{ one: number }>`
        SELECT 1 AS one
        FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${row.legal_entity_id}::uuid
          AND COALESCE(m.warehouse_id, ${defaultId}::uuid) = ${row.id}::uuid
        GROUP BY m.item_id
        HAVING pg_catalog.sum(m.quantity) <> 0
        LIMIT 1`.execute(ctx.trx);
      if (nonZero[0]) {
        throw new DomainError(
          'STOCK_WAREHOUSE_HAS_STOCK',
          409,
          'Kho này vẫn còn hàng tồn nên chưa thể ngừng sử dụng',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_finance.stock_warehouse')
      .set({ active: input.active, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ warehouseId: row.id, legalEntityId: row.legal_entity_id, active: input.active });
    return { active: input.active };
  },
});

export const stockWarehouseSetDefault = defineCommand({
  name: 'finance.stock_warehouse.set_default',
  input: zStockWarehouseSetDefault,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'finance.stock_warehouse', id: input.warehouseId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const initial = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.warehouseId)
      .executeTakeFirst();
    if (!initial) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');

    await lockEntityWarehouses(ctx, initial.legal_entity_id);
    const row = await ctx.trx
      .selectFrom('ludy_finance.stock_warehouse')
      .select(['id', 'legal_entity_id', 'is_default', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', initial.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('STOCK_WAREHOUSE_NOT_FOUND', 404, 'Không tìm thấy kho hàng này');
    if (!row.active) {
      throw new DomainError('STOCK_WAREHOUSE_INACTIVE', 409, 'Kho hàng đã ngừng sử dụng nên không thể đặt làm kho mặc định');
    }

    if (!row.is_default) {
      await ctx.trx
        .updateTable('ludy_finance.stock_warehouse')
        .set({ is_default: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', row.legal_entity_id)
        .where('is_default', '=', true)
        .execute();
      await ctx.trx
        .updateTable('ludy_finance.stock_warehouse')
        .set({ is_default: true, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }

    ctx.audit({ warehouseId: row.id, legalEntityId: row.legal_entity_id });
    return { id: row.id };
  },
});

export const stockWarehouseCommands = [stockWarehouseSave, stockWarehouseSetActive, stockWarehouseSetDefault];
export const stockWarehouseQueries = [stockWarehouseList];
