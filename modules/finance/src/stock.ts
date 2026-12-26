// SPDX-License-Identifier: AGPL-3.0-only
// Items of stock, the names a source uses for them, and the moves of stock (#2512, ADR-0045 point 1, plan stock-and-marketplaces.md sections 8.1 and 8.2):
// - finance.stock_item.save (owners, admins, members; R1): makes an item or edits one (name, unit, account, trade; the code and the entity stay). An item with moves keeps
//   its unit and its account (the database says so too).
// - finance.stock_item.set_active (same roles; R1): deactivates an item or brings it back. An item is never deleted.
// - finance.stock_alias.teach / forget (same roles; R1): the names a source uses for an item and the factor to its unit.
// - finance.stock_move.reverse (same roles; R1; the reason is required and goes to the audit trail, #2618 L3): the correction of a move, which is a reversing move of the opposite quantity; moves are append-only and written only here
//   and by the lines of a posted document (stock-lines.ts: the posting, finance.stock.assign and the void of a document), always through writeStockMove.
// - finance.stock_item.list / finance.stock_alias.list / finance.stock_move.list: every member reads. On hand is the sum of an item's moves, computed here, never a column.
// Quantities are decimal strings (numeric(20,6) in the database) and sums go through decimal.js; audit facts carry ids and counts, never a name (the one free text is the reason a person gives for a reversal, #2618).
import { sql } from 'kysely';
import { money } from '@ludy/l10n-vn';
import { z } from 'zod';
import { STOCK_ALIAS_LIST_MAX, zId, zStockAliasListInput, zStockAliasTeach, zStockItemInput, zStockItemListInput, zStockMoveRecord, zStockMoveReturn, zStockMoveReverse, type StockAlias, type StockItem, type StockMove } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { chartAccounts } from './accounts.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { isSaleOut, normalizeAlias, oppositeQuantity, plainQuantity, returnableQuantity, sameUnit } from './domain/stock.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { validateLotForItem } from './stock-lot.ts';
import { loadWarehouseForRead, resolveWarehouseId } from './stock-warehouse.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const BATCH_CHUNK_SIZE = 500;

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgMessage = (error: unknown) => String((error as { message?: unknown } | null)?.message ?? '');

// The one write of a move: every move of stock goes through here (the posting of a document's lines uses it too), so the checks are made once. The database holds the
// same rules (append-only, one move per line, a reversal is the opposite of one move and happens once, the entity is the item's).
export interface StockMoveWrite {
  itemId: string;
  date: string;
  // Signed decimal string, not zero.
  quantity: string;
  warehouseId?: string | null | undefined;
  lotId?: string | null | undefined;
  source:
    | { type: 'document_line'; documentId: string; lineNo: number }
    | { type: 'manual'; opening?: false }
    // Opening stock on hand when the books begin (#6762): carries its opening value, no ledger entry.
    | { type: 'manual'; opening: true; amount: string }
    | { type: 'reversal'; reversesMoveId: string }
    // A shipment (out) or a return (in) of a marketplace order line (#2515), each once per line.
    // `attempt` is the line's live attempt (#2633): unassigning a line moves it to the next one.
    | { type: 'order_line'; orderLineId: string; move: 'ship' | 'return'; attempt: number }
    // The adjustment of a count of stock (#2513), one per count line, with its value (whole dong, signed like the quantity).
    | { type: 'count'; countLineId: string; amount: string }
    // The delivery of a line of a CRM sales order (#2818, ADR-0050): one forward move per (order, line), a return is a reversal.
    | { type: 'crm_order_line'; orderId: string; lineNo: number }
    // A partial return of the goods of a sale (#3712): a stock-in of the same item that names the sale's stock-out it gives back; an undo is a reversal of it.
    | { type: 'sale_return'; returnOfMoveId: string }
    // A partial or full return of a manual stock-out (#11659, e.g. project material return): a stock-in linked to the outbound manual move.
    | { type: 'manual_return'; returnOfMoveId: string }
    // An inter-warehouse stock transfer (#7041): paired out (-qty) and in (+qty) moves written together on confirmation.
    | { type: 'transfer'; transferLineId: string; side: 'out' | 'in' };
}

// The date each move is written with. A month the entity has closed takes no move (the database refuses one, 20261124020000), and a non-count move dated on or before an item's latest
// confirmed stock count would count stock twice (the database refuses one, 20270328240000), so a move before that floor is written on today (or refused when the count itself is dated
// today, rather than pushing a move into the future), whatever its source: a correction is a move of the open month after the count, never back-dated, and a reversal never precedes the
// move it reverses. Each entity's lock is taken shared first (in sorted entity order), so these reads cannot miss a close or a count confirmation that is running.
export async function writeStockMovesBatch(ctx: CommandContext, moves: readonly StockMoveWrite[]): Promise<string[]> {
  if (moves.length === 0) return [];
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;

  const uniqueItemIds = [...new Set(moves.map((m) => m.itemId))];
  const itemRows = await ctx.trx
    .selectFrom('ludy_finance.stock_item')
    .select(['id', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', uniqueItemIds)
    .execute();
  const entityByItem = new Map<string, string>(itemRows.map((r) => [r.id, r.legal_entity_id]));

  const entityIds = [...new Set(itemRows.map((r) => r.legal_entity_id))].sort();
  for (const entityId of entityIds) {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, entityId)}, 0))`.execute(ctx.trx);
  }

  const firstOpenByEntity = new Map<string, string>();
  if (entityIds.length > 0) {
    const { rows } = await sql<{ legal_entity_id: string; first_open: string }>`
      SELECT p.legal_entity_id::text AS legal_entity_id, (pg_catalog.max(p.period_month) + interval '1 month')::date::text AS first_open
      FROM ludy_finance.stock_period p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ANY (${entityIds}::uuid[])
      GROUP BY p.legal_entity_id`.execute(ctx.trx);
    for (const r of rows) {
      if (r.first_open) firstOpenByEntity.set(r.legal_entity_id, r.first_open);
    }
  }

  const nonCountItemIds = [...new Set(moves.filter((m) => m.source.type !== 'count' && entityByItem.has(m.itemId)).map((m) => m.itemId))];
  const afterCountByItem = new Map<string, string>();
  if (nonCountItemIds.length > 0 && entityIds.length > 0) {
    const { rows } = await sql<{ item_id: string; after_count: string }>`
      SELECT l.item_id::text AS item_id, (pg_catalog.max(c.count_date) + 1)::date::text AS after_count
      FROM ludy_finance.stock_count_line l
      JOIN ludy_finance.stock_count c ON c.org_id = l.org_id AND c.id = l.count_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ANY (${entityIds}::uuid[])
        AND l.item_id = ANY (${nonCountItemIds}::uuid[])
        AND c.legal_entity_id = l.legal_entity_id
        AND c.status = 'confirmed'
      GROUP BY l.item_id`.execute(ctx.trx);
    for (const r of rows) {
      if (r.after_count) afterCountByItem.set(r.item_id, r.after_count);
    }
  }

  const reversesIds = [...new Set(moves.flatMap((m) => (m.source.type === 'reversal' ? [m.source.reversesMoveId] : [])))];
  const reversedDateById = new Map<string, string>();
  if (reversesIds.length > 0) {
    const { rows } = await sql<{ id: string; move_date: string }>`
      SELECT m.id::text AS id, m.move_date::text AS move_date
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY (${reversesIds}::uuid[])`.execute(ctx.trx);
    for (const r of rows) reversedDateById.set(r.id, r.move_date);
  }

  // The try of a line: one more than the moves it already made (the database accepts it only when the one before was reversed, and keeps two writers from taking the same).
  const docIds = [...new Set(moves.flatMap((m) => (m.source.type === 'document_line' ? [m.source.documentId] : [])))];
  const maxAttemptByDocLine = new Map<string, number>();
  if (docIds.length > 0) {
    const { rows } = await sql<{ document_id: string; line_no: number; max_attempt: number }>`
      SELECT m.document_id::text AS document_id, m.line_no, pg_catalog.max(m.line_attempt)::int AS max_attempt
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.source_type = 'document_line'
        AND m.document_id = ANY (${docIds}::uuid[])
      GROUP BY m.document_id, m.line_no`.execute(ctx.trx);
    for (const r of rows) maxAttemptByDocLine.set(`${r.document_id}:${r.line_no}`, Number(r.max_attempt));
  }

  let today: string | null = null;
  const rowsToInsert = [];
  for (const move of moves) {
    const entityId = entityByItem.get(move.itemId);
    let date = move.date;
    // An item that is not there is refused by the insert, with the foreign key's own error.
    if (entityId !== undefined) {
      const firstOpen = firstOpenByEntity.get(entityId) ?? null;
      const afterCount = move.source.type === 'count' ? null : (afterCountByItem.get(move.itemId) ?? null);
      const reversedDate = move.source.type === 'reversal' ? (reversedDateById.get(move.source.reversesMoveId) ?? null) : null;
      const floor = [firstOpen, afterCount, reversedDate].filter((v): v is string => v !== null).sort().at(-1) ?? null;
      if (floor !== null && date < floor) {
        if (today === null) today = await databaseToday(ctx.trx);
        if (afterCount !== null && today < afterCount) {
          throw new DomainError(
            'STOCK_COUNT_MOVE_DATE',
            409,
            'Mặt hàng này đã kiểm kê xác nhận đến ngày hôm nay nên chưa thể ghi biến động cùng ngày; hãy ghi vào ngày sau kiểm kê',
          );
        }
        date = today >= floor ? today : floor;
      }
    }

    let attempt: number | null = null;
    if (move.source.type === 'document_line') {
      const key = `${move.source.documentId}:${move.source.lineNo}`;
      attempt = (maxAttemptByDocLine.get(key) ?? 0) + 1;
      maxAttemptByDocLine.set(key, attempt);
    }

    rowsToInsert.push({
      org_id: ctx.orgId,
      item_id: move.itemId,
      move_date: date,
      quantity: move.quantity,
      source_type: move.source.type,
      document_id: move.source.type === 'document_line' ? move.source.documentId : null,
      line_no: move.source.type === 'document_line' ? move.source.lineNo : null,
      line_attempt: attempt,
      order_line_id: move.source.type === 'order_line' ? move.source.orderLineId : null,
      order_move: move.source.type === 'order_line' ? move.source.move : null,
      order_attempt: move.source.type === 'order_line' ? move.source.attempt : 1,
      count_line_id: move.source.type === 'count' ? move.source.countLineId : null,
      crm_order_id: move.source.type === 'crm_order_line' ? move.source.orderId : null,
      crm_order_line_no: move.source.type === 'crm_order_line' ? move.source.lineNo : null,
      amount: move.source.type === 'count' ? move.source.amount : move.source.type === 'manual' && move.source.opening ? move.source.amount : null,
      reverses_move_id: move.source.type === 'reversal' ? move.source.reversesMoveId : null,
      return_of_move_id:
        move.source.type === 'sale_return' || move.source.type === 'manual_return' ? move.source.returnOfMoveId : null,
      is_opening: move.source.type === 'manual' && move.source.opening === true,
      warehouse_id: move.warehouseId ?? null,
      lot_id: move.lotId ?? null,
      transfer_line_id: move.source.type === 'transfer' ? move.source.transferLineId : null,
      transfer_side: move.source.type === 'transfer' ? move.source.side : null,
      created_by: userId,
    });
  }

  const ids: string[] = [];
  for (let start = 0; start < rowsToInsert.length; start += BATCH_CHUNK_SIZE) {
    const chunk = rowsToInsert.slice(start, start + BATCH_CHUNK_SIZE);
    const inserted = await ctx.trx.insertInto('ludy_finance.stock_move').values(chunk).returning('id').execute();
    for (const r of inserted) ids.push(r.id);
  }
  return ids;
}

export async function writeStockMove(ctx: CommandContext, move: StockMoveWrite): Promise<string> {
  const [id] = await writeStockMovesBatch(ctx, [move]);
  return id as string;
}

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export async function loadItem(ctx: Ctx, itemId: string) {
  const item = await ctx.trx
    .selectFrom('ludy_finance.stock_item')
    .select(['id', 'legal_entity_id', 'code', 'name', 'unit', 'stock_account', 'trade', 'active', 'track_lots'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', itemId)
    .executeTakeFirst();
  if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
  return item;
}

// The account an item is booked to is a goods account of the entity's chart (156 or a sub-account under Vietnam;
// 1200/1210/1220/1230 under international standards) that is in use.
async function assertStockAccount(ctx: QueryContext, code: string, legalEntityId: string): Promise<void> {
  const today = await databaseToday(ctx.trx);
  const regime = regimeOf(await booksOn(ctx, legalEntityId, today));
  if (isInternationalRegime(regime)) {
    const account = (await chartAccounts(ctx, [code], { legalEntityId, date: today })).get(code);
    if (!account) throw new DomainError('STOCK_ACCOUNT_UNKNOWN', 422, 'Inventory account is not in the entity chart of accounts');
    const allowed = [
      accountFor(regime, 'inventory_merchandise'),
      accountFor(regime, 'inventory_raw_materials'),
      accountFor(regime, 'inventory_wip'),
      accountFor(regime, 'inventory_finished_goods'),
    ];
    if (!allowed.includes(account.code)) {
      throw new DomainError('STOCK_ACCOUNT_KIND', 422, `Inventory items must post to an inventory account (${allowed.join(', ')})`);
    }
    return;
  }
  const account = (await chartAccounts(ctx, [code])).get(code);
  if (!account) throw new DomainError('STOCK_ACCOUNT_UNKNOWN', 422, 'Tài khoản kho này không có trong hệ thống tài khoản');
  if (!account.active) throw new DomainError('STOCK_ACCOUNT_INACTIVE', 422, 'Tài khoản kho này đã ngừng sử dụng');
  if (account.rootCode !== '156') throw new DomainError('STOCK_ACCOUNT_KIND', 422, 'Hàng hóa ghi vào tài khoản 156 hoặc tài khoản con của nó');
}

export const stockItemSave = defineCommand({
  name: 'finance.stock_item.save',
  input: zStockItemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => (input.itemId ? { type: 'finance.stock_item', id: input.itemId } : null),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    if (input.itemId === null) {
      const entity = await resolveLegalEntity(ctx, input.legalEntityId);
      await assertStockAccount(ctx, input.stockAccount, entity);
      try {
        const row = await ctx.trx
          .insertInto('ludy_finance.stock_item')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: entity,
            code: input.code,
            name: input.name,
            unit: input.unit,
            stock_account: input.stockAccount,
            trade: input.trade,
            track_lots: input.trackLots ?? false,
            created_by: userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        ctx.audit({ itemId: row.id, legalEntityId: entity, created: true });
        return { id: row.id };
      } catch (error) {
        if (pgCode(error) === '23505') throw new DomainError('STOCK_ITEM_CODE_EXISTS', 409, 'Mã hàng này đã có trong pháp nhân này');
        throw error;
      }
    }
    // The item row is locked before it is read: the unit comparison and the taught-names check below then read committed state, and a name taught meanwhile (its foreign key takes
    // a share of this row) waits for this commit instead of slipping between the check and the update.
    await ctx.trx.selectFrom('ludy_finance.stock_item').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.itemId).forUpdate().executeTakeFirst();
    const item = await loadItem(ctx, input.itemId);
    await assertStockAccount(ctx, input.stockAccount, item.legal_entity_id);
    if (input.code !== item.code) throw new DomainError('STOCK_ITEM_CODE_FIXED', 422, 'Mã hàng không đổi được sau khi đã tạo');
    if (input.legalEntityId !== null && input.legalEntityId !== item.legal_entity_id) throw new DomainError('STOCK_ITEM_ENTITY_FIXED', 422, 'Mặt hàng thuộc về một pháp nhân và không đổi sang pháp nhân khác được');
    // A taught name carries a factor against the item's unit, so the unit stays while names are taught: the factor would otherwise be applied to a unit it was not made for.
    if (!sameUnit(input.unit, item.unit)) {
      const taught = await ctx.trx.selectFrom('ludy_finance.stock_alias').select('id').where('org_id', '=', ctx.orgId).where('item_id', '=', item.id).limit(1).executeTakeFirst();
      if (taught) throw new DomainError('STOCK_ITEM_IN_USE', 409, 'Mặt hàng đã có tên gán với hệ số quy đổi theo đơn vị hiện tại; hãy bỏ gán các tên trước khi đổi đơn vị tính');
    }
    try {
      await ctx.trx
        .updateTable('ludy_finance.stock_item')
        .set({
          name: input.name,
          unit: input.unit,
          stock_account: input.stockAccount,
          trade: input.trade,
          ...(input.trackLots !== undefined ? { track_lots: input.trackLots } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.id)
        .execute();
    } catch (error) {
      if (pgMessage(error).includes('STOCK_ITEM_IN_USE')) throw new DomainError('STOCK_ITEM_IN_USE', 409, 'Mặt hàng đã có phát sinh nên không đổi đơn vị tính hoặc tài khoản kho được');
      if (pgMessage(error).includes('STOCK_ITEM_TRACK_LOTS_LOCKED')) {
        throw new DomainError('STOCK_ITEM_TRACK_LOTS_LOCKED', 409, 'Mặt hàng đã có phát sinh gắn lô nên không thể tắt theo dõi lô');
      }
      throw error;
    }
    ctx.audit({ itemId: item.id, legalEntityId: item.legal_entity_id, created: false });
    return { id: item.id };
  },
});

export const stockItemSetActive = defineCommand({
  name: 'finance.stock_item.set_active',
  input: z.strictObject({ itemId: zId, active: z.boolean() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.stock_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ active: boolean }> => {
    const item = await loadItem(ctx, input.itemId);
    await ctx.trx.updateTable('ludy_finance.stock_item').set({ active: input.active, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', item.id).execute();
    ctx.audit({ itemId: item.id, active: input.active });
    return { active: input.active };
  },
});

export const stockAliasTeach = defineCommand({
  name: 'finance.stock_alias.teach',
  input: zStockAliasTeach,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.stock_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ id: string; existing: boolean }> => {
    const item = await loadItem(ctx, input.itemId);
    if (!item.active) throw new DomainError('STOCK_ITEM_INACTIVE', 409, 'Mặt hàng này đã ngừng dùng, hãy bật lại trước khi gán tên cho nó');
    const key = normalizeAlias(input.key);
    if (key === '') throw new DomainError('STOCK_ALIAS_EMPTY', 422, 'Tên dùng để nhận ra mặt hàng không được để trống');
    const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const inserted = await ctx.trx
      .insertInto('ludy_finance.stock_alias')
      .values({ org_id: ctx.orgId, item_id: item.id, source: input.source, alias_key: key, factor: input.factor, source_unit: input.unit ?? null, created_by: userId })
      // The same name taught twice is the same alias; a name another item holds is refused below.
      .onConflict((conflict) => conflict.columns(['org_id', 'legal_entity_id', 'source', 'alias_key']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) {
      ctx.audit({ itemId: item.id, aliasId: inserted.id });
      return { id: inserted.id, existing: false };
    }
    const held = await ctx.trx
      .selectFrom('ludy_finance.stock_alias')
      .select(['id', 'item_id', 'factor', 'source_unit'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', item.legal_entity_id)
      .where('source', '=', input.source)
      .where('alias_key', '=', key)
      .executeTakeFirstOrThrow();
    if (held.item_id !== item.id) throw new DomainError('STOCK_ALIAS_TAKEN', 409, 'Tên này đã được gán cho một mặt hàng khác; hãy bỏ gán ở đó trước');
    // A name taught in a unit is the same alias only in that unit: teaching it again in a unit when it holds none (or another) is refused, never left unscoped, so its factor is
    // never applied to a unit it was not made for. Taught again with no unit, it is the alias it was.
    const otherUnit = input.unit !== undefined && !sameUnit(held.source_unit, input.unit);
    if (plainQuantity(held.factor) !== plainQuantity(input.factor) || otherUnit) throw new DomainError('STOCK_ALIAS_FACTOR', 409, 'Tên này đã được gán cho mặt hàng này với một hệ số hoặc đơn vị quy đổi khác; hãy bỏ gán rồi gán lại');
    return { id: held.id, existing: true };
  },
});

export const stockAliasForget = defineCommand({
  name: 'finance.stock_alias.forget',
  input: z.strictObject({ aliasId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<{ removed: boolean }> => {
    const gone = await ctx.trx.deleteFrom('ludy_finance.stock_alias').where('org_id', '=', ctx.orgId).where('id', '=', input.aliasId).executeTakeFirst();
    const removed = Number(gone.numDeletedRows) > 0;
    ctx.audit({ aliasId: input.aliasId, removed });
    return { removed };
  },
});

// The names taught to one item (#7467), newest first and bounded: the item's entity and the item id are the leading columns of stock_alias_item_idx. Every member reads, as the
// item list does; the row policies (le_scope) hold the entity limit, and loadItem answers 404 for an item the caller cannot read.
export const stockAliasList = defineQuery({
  name: 'finance.stock_alias.list',
  input: zStockAliasListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockAlias[]> => {
    const item = await loadItem(ctx, input.itemId);
    const rows = await ctx.trx
      .selectFrom('ludy_finance.stock_alias')
      .select(['id', 'item_id', 'source', 'alias_key', 'factor', 'source_unit', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', item.legal_entity_id)
      .where('item_id', '=', item.id)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(STOCK_ALIAS_LIST_MAX)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      itemId: r.item_id,
      source: r.source,
      key: r.alias_key,
      factor: plainQuantity(String(r.factor)),
      unit: r.source_unit,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  },
});

export const stockMoveRecord = defineCommand({
  name: 'finance.stock_move.record',
  input: zStockMoveRecord,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.stock_item', id: input.itemId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const item = await loadItem(ctx, input.itemId);
    if (!item.active) throw new DomainError('STOCK_ITEM_INACTIVE', 409, 'Mặt hàng này đã ngừng sử dụng');
    let warehouseId: string | null;
    let lotId: string | null;
    let source: StockMoveWrite['source'] = { type: 'manual' };

    if (input.returnOfMoveId) {
      if (!money(input.quantity).greaterThan(0)) {
        throw new DomainError('STOCK_RETURN_POSITIVE_REQUIRED', 422, 'Số lượng hoàn nhập kho phải lớn hơn 0');
      }
      // Take the same advisory lock stockMoveReverse and stock_move_return_guard acquire so
      // concurrent partial returns and reversals of the original stock-out serialize strictly (#11659).
      await lockSaleReturns(ctx, input.returnOfMoveId);
      const orig = await ctx.trx
        .selectFrom('ludy_finance.stock_move')
        .select(['id', 'item_id', 'legal_entity_id', 'quantity', 'source_type', 'is_opening', 'warehouse_id', 'lot_id', 'move_date'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.returnOfMoveId)
        .executeTakeFirst();
      if (!orig) {
        throw new DomainError('STOCK_MOVE_NOT_FOUND', 404, 'Không tìm thấy phát sinh kho gốc');
      }
      if (
        orig.item_id !== item.id ||
        orig.legal_entity_id !== item.legal_entity_id ||
        orig.source_type !== 'manual' ||
        orig.is_opening ||
        !money(orig.quantity).isNegative()
      ) {
        throw new DomainError(
          'STOCK_RETURN_INVALID_ORIGINAL',
          409,
          'Chỉ ghi nhận hoàn nhập cho phát sinh xuất kho thủ công cùng mặt hàng và pháp nhân',
        );
      }
      const origMoveDate = typeof orig.move_date === 'string' ? orig.move_date : new Date(orig.move_date).toISOString().slice(0, 10);
      if (input.date < origMoveDate) {
        throw new DomainError('STOCK_RETURN_BEFORE_ORIGINAL', 422, 'Ngày hoàn nhập kho không được trước ngày phát sinh xuất gốc');
      }
      if (input.warehouseId !== undefined && input.warehouseId !== null) {
        const resolved = await resolveWarehouseId(ctx, item.legal_entity_id, input.warehouseId);
        if (resolved !== orig.warehouse_id) {
          throw new DomainError(
            'STOCK_RETURN_WAREHOUSE_MISMATCH',
            409,
            'Kho hoàn nhập không khớp với kho của phát sinh xuất gốc',
          );
        }
        warehouseId = resolved;
      } else {
        // Validate inherited warehouse through the same active/entity guard as explicit warehouseId.
        warehouseId = await resolveWarehouseId(ctx, item.legal_entity_id, orig.warehouse_id);
      }
      const requestedLotId = input.lotId !== undefined && input.lotId !== null ? input.lotId : orig.lot_id;
      if (orig.lot_id !== null && requestedLotId !== orig.lot_id) {
        throw new DomainError('STOCK_RETURN_LOT_MISMATCH', 409, 'Lô hàng hoàn nhập không khớp với lô của phát sinh xuất gốc');
      }
      lotId = await validateLotForItem(ctx, item, requestedLotId);
      const reversed = await ctx.trx
        .selectFrom('ludy_finance.stock_move')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('reverses_move_id', '=', orig.id)
        .executeTakeFirst();
      if (reversed) {
        throw new DomainError('STOCK_RETURN_REVERSED', 409, 'Lần xuất này đã được đảo nên không ghi nhận hàng trả lại nữa');
      }
      const returnedSoFar = (await liveReturnsOf(ctx, orig.id)).reduce((sum, r) => sum.plus(r.quantity), money('0'));
      const left = money(orig.quantity).negated().minus(returnedSoFar);
      if (money(input.quantity).greaterThan(left)) {
        throw new DomainError(
          'STOCK_RETURN_EXCEEDS',
          409,
          `Số lượng trả lại vượt quá số còn trả được (${plainQuantity(left.toFixed())})`,
          { returnable: plainQuantity(left.toFixed()) },
        );
      }
      source = { type: 'manual_return', returnOfMoveId: orig.id };
    } else {
      warehouseId = await resolveWarehouseId(ctx, item.legal_entity_id, input.warehouseId);
      lotId = await validateLotForItem(ctx, item, input.lotId);
    }

    let id: string;
    try {
      id = await writeStockMove(ctx, {
        itemId: item.id,
        date: input.date,
        quantity: plainQuantity(input.quantity),
        warehouseId,
        lotId,
        source,
      });
    } catch (error) {
      if (pgCode(error) === '23514' && /STOCK_RETURN_EXCEEDS/.test(pgMessage(error))) {
        throw new DomainError('STOCK_RETURN_EXCEEDS', 409, 'Số lượng trả lại vượt quá số còn trả được');
      }
      if (pgCode(error) === '23514' && /STOCK_RETURN_REVERSED/.test(pgMessage(error))) {
        throw new DomainError('STOCK_RETURN_REVERSED', 409, 'Lần xuất này đã được đảo nên không ghi nhận hàng trả lại nữa');
      }
      if (pgCode(error) === '23514' && /STOCK_RETURN_WAREHOUSE_MISMATCH/.test(pgMessage(error))) {
        throw new DomainError('STOCK_RETURN_WAREHOUSE_MISMATCH', 409, 'Kho hoàn nhập không khớp với kho của phát sinh xuất gốc');
      }
      if (pgCode(error) === '23514' && /STOCK_RETURN_LOT_MISMATCH/.test(pgMessage(error))) {
        throw new DomainError('STOCK_RETURN_LOT_MISMATCH', 409, 'Lô hàng hoàn nhập không khớp với lô của phát sinh xuất gốc');
      }
      if (pgCode(error) === '23514' && /STOCK_RETURN_BEFORE_ORIGINAL/.test(pgMessage(error))) {
        throw new DomainError('STOCK_RETURN_BEFORE_ORIGINAL', 422, 'Ngày hoàn nhập kho không được trước ngày phát sinh xuất gốc');
      }
      if (pgCode(error) === '23514' && /STOCK_RETURN_INVALID_ORIGINAL/.test(pgMessage(error))) {
        throw new DomainError(
          'STOCK_RETURN_INVALID_ORIGINAL',
          409,
          'Chỉ ghi nhận hoàn nhập cho phát sinh xuất kho thủ công cùng mặt hàng và pháp nhân',
        );
      }
      throw error;
    }
    ctx.audit({
      moveId: id,
      itemId: item.id,
      legalEntityId: item.legal_entity_id,
      ...(warehouseId ? { warehouseId } : {}),
      ...(lotId ? { lotId } : {}),
      ...(input.returnOfMoveId ? { returnOfMoveId: input.returnOfMoveId } : {}),
      quantity: plainQuantity(input.quantity),
    });
    return { id };
  },
});

export const stockMoveReverse = defineCommand({
  name: 'finance.stock_move.reverse',
  input: zStockMoveReverse,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.stock_move', id: input.moveId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const move = await ctx.trx
      .selectFrom('ludy_finance.stock_move')
      .select(['id', 'item_id', 'quantity', 'source_type', 'return_of_move_id', 'is_opening', 'warehouse_id', 'lot_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.moveId)
      .executeTakeFirst();
    if (!move) throw new DomainError('STOCK_MOVE_NOT_FOUND', 404, 'Không tìm thấy phát sinh kho này');
    // The undo of a return and the cascade that undoes the returns of a sale take the sale's lock first, so each sees what the other committed.
    await lockSaleReturns(ctx, move.return_of_move_id ?? move.id);
    if (move.source_type === 'reversal') throw new DomainError('STOCK_MOVE_IS_REVERSAL', 409, 'Đây đã là một phát sinh đảo, không đảo thêm được');
    if (move.is_opening) throw new DomainError('STOCK_MOVE_OPENING', 409, 'Phát sinh tồn đầu kỳ không đảo được');
    // The stock an order line moved follows the line's own shipment and a person's "goods back" answer (#4355); reversing it alone would leave the line shipped with nothing to move again.
    if (move.source_type === 'count') throw new DomainError('STOCK_MOVE_COUNT', 409, 'Phát sinh này là điều chỉnh của một lần kiểm kê nên không đảo được; hãy kiểm kê lại');
    if (move.source_type === 'transfer') {
      throw new DomainError(
        'STOCK_MOVE_TRANSFER_USE_REVERSE',
        409,
        'Phát sinh này thuộc phiếu chuyển kho nội bộ nên không đảo lẻ từng dòng; hãy đảo toàn bộ phiếu chuyển kho',
      );
    }
    if (move.source_type === 'order_line') throw new DomainError('STOCK_MOVE_ORDER_LINE', 409, 'Phát sinh này đến từ đơn hàng sàn nên không đảo riêng được; hãy bỏ gán dòng đơn hàng đó, hoặc, nếu hàng đã về, xác nhận "hàng đã về" ở việc cần làm để nhập lại kho');
    const done = await ctx.trx.selectFrom('ludy_finance.stock_move').select('id').where('org_id', '=', ctx.orgId).where('reverses_move_id', '=', move.id).executeTakeFirst();
    if (done) throw new DomainError('STOCK_MOVE_REVERSED', 409, 'Phát sinh kho này đã được đảo');
    // The returns of a sale or a manual stock-out come back first (the database holds the same rule):
    // reversing the original stock-out under them would put the returned pieces back twice.
    if ((await liveReturnsOf(ctx, move.id)).length > 0) throw new DomainError('STOCK_MOVE_HAS_RETURN', 409, 'Lần xuất này đã có hàng trả lại; hãy đảo các lần trả lại trước');
    // Two reversals at once: the second meets the unique index (a move is reversed once), and the move rows cannot be locked here (the tenant role only reads and inserts).
    try {
      const id = await writeStockMove(ctx, {
        itemId: move.item_id,
        date: await databaseToday(ctx.trx),
        quantity: oppositeQuantity(move.quantity),
        warehouseId: move.warehouse_id,
        lotId: move.lot_id,
        source: { type: 'reversal', reversesMoveId: move.id },
      });
      ctx.audit({ moveId: move.id, reversalId: id, reason: input.reason });
      return { id };
    } catch (error) {
      if (pgCode(error) === '23505') throw new DomainError('STOCK_MOVE_REVERSED', 409, 'Phát sinh kho này đã được đảo');
      if (pgCode(error) === '23514' && /STOCK_MOVE_HAS_RETURN/.test(pgMessage(error))) {
        throw new DomainError('STOCK_MOVE_HAS_RETURN', 409, 'Lần xuất này đã có hàng trả lại; hãy đảo các lần trả lại trước');
      }
      throw error;
    }
  },
});

export const stockItemList = defineQuery({
  name: 'finance.stock_item.list',
  input: zStockItemListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockItem[]> => {
    const moveAgg = ctx.trx
      .selectFrom('ludy_finance.stock_move as m')
      .select(['m.org_id', 'm.item_id'])
      .select(sql<string>`coalesce(pg_catalog.sum(m.quantity), 0)::text`.as('on_hand'))
      .select(sql<number>`pg_catalog.count(*)::int`.as('moves'))
      .where('m.org_id', '=', ctx.orgId)
      .$if(Boolean(input.legalEntityId), (qb) => qb.where('m.legal_entity_id', '=', input.legalEntityId as string))
      .$if(Boolean(input.ids?.length), (qb) => qb.where('m.item_id', 'in', input.ids as string[]))
      .groupBy(['m.org_id', 'm.item_id'])
      .as('agg');

    let query = ctx.trx
      .selectFrom('ludy_finance.stock_item as i')
      .leftJoin(moveAgg, (join) => join.onRef('agg.org_id', '=', 'i.org_id').onRef('agg.item_id', '=', 'i.id'))
      .select([
        'i.id',
        'i.legal_entity_id',
        'i.code',
        'i.name',
        'i.unit',
        'i.kind',
        'i.stock_account',
        'i.trade',
        'i.active',
        'i.track_lots',
        'agg.on_hand',
        'agg.moves',
      ])
      .where('i.org_id', '=', ctx.orgId);
    if (input.legalEntityId) query = query.where('i.legal_entity_id', '=', input.legalEntityId);
    if (!input.includeInactive) query = query.where('i.active', '=', true);
    if (input.ids && input.ids.length > 0) query = query.where('i.id', 'in', input.ids);
    if (input.search) {
      const escaped = input.search.replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      query = query.where((eb) =>
        eb.or([
          sql<boolean>`i.code ILIKE ${pattern} ESCAPE '\\'`,
          sql<boolean>`i.name ILIKE ${pattern} ESCAPE '\\'`,
        ]),
      );
    }
    query = query.orderBy('i.code').orderBy('i.id');
    if (input.limit !== undefined) query = query.limit(input.limit);
    if (input.offset !== undefined) query = query.offset(input.offset);
    const rows = await query.execute();
    return rows.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      code: r.code,
      name: r.name,
      unit: r.unit,
      kind: r.kind,
      stockAccount: r.stock_account,
      trade: r.trade,
      active: r.active,
      trackLots: r.track_lots,
      onHand: plainQuantity(r.on_hand ?? '0'),
      moves: Number(r.moves ?? 0),
    }));
  },
});

// The returns of a sale or manual stock-out move that are still live (not undone by a reversal): their ids, quantities, and warehouses, oldest first.
export async function liveReturnsOf(ctx: Ctx, moveId: string): Promise<Array<{ id: string; itemId: string; quantity: string; date: string; warehouseId: string | null; lotId: string | null }>> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.stock_move as q')
    .select(['q.id', 'q.item_id', 'q.quantity', 'q.move_date', 'q.warehouse_id', 'q.lot_id'])
    .where('q.org_id', '=', ctx.orgId)
    .where('q.return_of_move_id', '=', moveId)
    .where('q.source_type', 'in', ['sale_return', 'manual_return'])
    .where((eb) => eb.not(eb.exists(eb.selectFrom('ludy_finance.stock_move as r').select('r.id').whereRef('r.org_id', '=', 'q.org_id').whereRef('r.reverses_move_id', '=', 'q.id'))))
    .orderBy('q.id')
    .execute();
  return rows.map((r) => ({ id: r.id, itemId: r.item_id, quantity: plainQuantity(r.quantity), date: typeof r.move_date === 'string' ? r.move_date : new Date(r.move_date).toISOString().slice(0, 10), warehouseId: r.warehouse_id ?? null, lotId: r.lot_id ?? null }));
}

// The one lock every writer that touches the returns of a sale takes first: a new return, the undo of one, and the cascade that undoes them all before the sale is reversed. It is the lock the
// database guard takes (stock_move_return_guard), taken here before the returns are listed, so what is listed is what stands when the cascade writes. Transaction-level, so it ends with the command.
// Lock order, the same as the trigger's: the entity's shared lock first (what writeStockMove takes), then the sale's.
export async function lockSaleReturns(ctx: Ctx, saleMoveId: string): Promise<void> {
  const sale = await ctx.trx
    .selectFrom('ludy_finance.stock_move as m')
    .innerJoin('ludy_finance.stock_item as i', (j) => j.onRef('i.org_id', '=', 'm.org_id').onRef('i.id', '=', 'm.item_id'))
    .select('i.legal_entity_id')
    .where('m.org_id', '=', ctx.orgId)
    .where('m.id', '=', saleMoveId)
    .executeTakeFirst();
  if (sale) await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, sale.legal_entity_id)}, 0))`.execute(ctx.trx);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.stock_move_return:${ctx.orgId}:${saleMoveId}`}, 0))`.execute(ctx.trx);
}

// Undoes the live returns of a sale move, each by the reversal move of its own item, on `date`. The sale move itself cannot be reversed while a return of it is live (the database holds the rule),
// so every flow that reverses a sale move (the void of its document, the return of a delivered CRM order line) calls this first. The goods that really came back are returned again by a person
// against whatever replaces the sale.
export async function reverseLiveReturns(ctx: CommandContext, moveId: string, date: string): Promise<number> {
  await lockSaleReturns(ctx, moveId);
  const live = await liveReturnsOf(ctx, moveId);
  // An undo is never dated before the return it undoes (a void dated in October of a sale returned in November would leave October with a move that cancels nothing there).
  await writeStockMovesBatch(
    ctx,
    live.map((back) => ({
      itemId: back.itemId,
      date: back.date > date ? back.date : date,
      quantity: oppositeQuantity(back.quantity),
      warehouseId: back.warehouseId,
      lotId: back.lotId,
      source: { type: 'reversal', reversesMoveId: back.id },
    })),
  );
  return live.length;
}

// A partial return of the goods of a sale (#3712 slice 1, plan stock-and-marketplaces.md 8.2 and 8.3). A person says how many pieces of a sale's stock-out came back; the stock-in is of the same
// item, dated today (a closed month takes it in the open one, like every move) and priced by the month close at the month's average, so the cost comes back in the close entry a person approves
// (Dr 156 / Cr 632). No entry is posted here and revenue and output VAT are not touched: they follow the credit or adjustment invoice. The database holds the rules (the move is a sale's stock-out of
// this item, is not reversed, and the live returns stay within what was sold) under a lock on the sale move; the checks here give the person the reason.
export const stockMoveReturn = defineCommand({
  name: 'finance.stock_move.return',
  input: zStockMoveReturn,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'finance.stock_move', id: input.moveId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const move = await ctx.trx
      .selectFrom('ludy_finance.stock_move')
      .select(['id', 'item_id', 'quantity', 'source_type', 'warehouse_id', 'lot_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.moveId)
      .executeTakeFirst();
    if (!move) throw new DomainError('STOCK_MOVE_NOT_FOUND', 404, 'Không tìm thấy phát sinh kho này');
    await lockSaleReturns(ctx, move.id);
    if (!isSaleOut({ source: move.source_type, quantity: move.quantity })) {
      throw new DomainError('STOCK_RETURN_NOT_SALE', 409, 'Chỉ ghi nhận hàng trả lại cho một lần xuất bán hàng');
    }
    const reversed = await ctx.trx.selectFrom('ludy_finance.stock_move').select('id').where('org_id', '=', ctx.orgId).where('reverses_move_id', '=', move.id).executeTakeFirst();
    if (reversed) throw new DomainError('STOCK_RETURN_REVERSED', 409, 'Lần xuất này đã được đảo nên không ghi nhận hàng trả lại nữa');
    const returned = (await liveReturnsOf(ctx, move.id)).reduce((sum, r) => sum.plus(r.quantity), money('0'));
    const left = money(move.quantity).negated().minus(returned);
    if (money(input.quantity).greaterThan(left)) {
      throw new DomainError('STOCK_RETURN_EXCEEDS', 409, `Số lượng trả lại vượt quá số còn trả được (${plainQuantity(left.toFixed())})`, { returnable: plainQuantity(left.toFixed()) });
    }
    try {
      const id = await writeStockMove(ctx, {
        itemId: move.item_id,
        date: await databaseToday(ctx.trx),
        quantity: plainQuantity(input.quantity),
        warehouseId: move.warehouse_id,
        lotId: move.lot_id,
        source: { type: 'sale_return', returnOfMoveId: move.id },
      });
      ctx.audit({ moveId: move.id, returnId: id, quantity: plainQuantity(input.quantity) });
      return { id };
    } catch (error) {
      // Two returns at once: the second meets the guard under the lock on the sale move.
      if (pgCode(error) === '23514' && /STOCK_RETURN_EXCEEDS/.test(pgMessage(error))) throw new DomainError('STOCK_RETURN_EXCEEDS', 409, 'Số lượng trả lại vượt quá số còn trả được');
      // The sale was reversed between the check and the insert: the same conflict as the check gives.
      if (pgCode(error) === '23514' && /STOCK_RETURN_REVERSED/.test(pgMessage(error))) throw new DomainError('STOCK_RETURN_REVERSED', 409, 'Lần xuất này đã được đảo nên không ghi nhận hàng trả lại nữa');
      throw error;
    }
  },
});

export const stockMoveList = defineQuery({
  name: 'finance.stock_move.list',
  // `moveId` reads one known move of the item however many newer ones exist (#11802); the item, tenant and entity limits still apply.
  input: z.strictObject({ itemId: zId, moveId: zId.optional(), limit: z.number().int().min(1).max(500).optional(), warehouseId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<StockMove[]> => {
    const item = await loadItem(ctx, input.itemId);
    const wh = input.warehouseId ? await loadWarehouseForRead(ctx, input.warehouseId, item.legal_entity_id) : null;
    let query = ctx.trx
      .selectFrom('ludy_finance.stock_move as m')
      .select(['m.id', 'm.item_id', 'm.legal_entity_id', 'm.warehouse_id', 'm.lot_id', 'm.move_date', 'm.quantity', 'm.source_type', 'm.document_id', 'm.line_no', 'm.reverses_move_id', 'm.return_of_move_id', 'm.is_opening'])
      .select((eb) => eb.exists(eb.selectFrom('ludy_finance.stock_move as r').select('r.id').whereRef('r.org_id', '=', 'm.org_id').whereRef('r.reverses_move_id', '=', 'm.id')).as('reversed'))
      // What the live returns (not undone) of this move already took back (sale_return or manual_return).
      .select(
        sql<string>`(SELECT COALESCE(SUM(q.quantity), 0) FROM ludy_finance.stock_move q WHERE q.org_id = m.org_id AND q.return_of_move_id = m.id AND q.source_type IN ('sale_return', 'manual_return')
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = q.org_id AND r.reverses_move_id = q.id))`.as('returned'),
      )
      .where('m.org_id', '=', ctx.orgId)
      .where('m.item_id', '=', input.itemId);
    if (input.moveId) query = query.where('m.id', '=', input.moveId);
    if (wh) {
      query = wh.isDefault
        ? query.where((eb) => eb.or([eb('m.warehouse_id', '=', wh.id), eb('m.warehouse_id', 'is', null)]))
        : query.where('m.warehouse_id', '=', wh.id);
    }
    const rows = await query
      .orderBy('m.move_date', 'desc')
      .orderBy('m.id', 'desc')
      .limit(input.limit ?? 200)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      itemId: r.item_id,
      legalEntityId: r.legal_entity_id,
      warehouseId: r.warehouse_id,
      lotId: r.lot_id,
      date: typeof r.move_date === 'string' ? r.move_date : new Date(r.move_date).toISOString().slice(0, 10),
      quantity: plainQuantity(r.quantity),
      source: r.source_type,
      documentId: r.document_id,
      lineNo: r.line_no,
      reversesMoveId: r.reverses_move_id,
      reversed: Boolean(r.reversed),
      returnOfMoveId: r.return_of_move_id,
      returnable: !r.reversed && isSaleOut({ source: r.source_type, quantity: r.quantity }) ? returnableQuantity(r.quantity, r.returned) : '0',
      isOpening: r.is_opening,
    }));
  },
});

export const stockCommands = [stockItemSave, stockItemSetActive, stockAliasTeach, stockAliasForget, stockMoveRecord, stockMoveReverse, stockMoveReturn];
export const stockQueries = [stockItemList, stockAliasList, stockMoveList];
