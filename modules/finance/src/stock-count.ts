// SPDX-License-Identifier: AGPL-3.0-only
// The count of stock (kiểm kê, #2513 part b, ADR-0045 point 2, plan stock-and-marketplaces.md section 8.2): a person counts the goods on a day and types what was counted per item; the server
// works out the difference from the books (the item's moves up to that day), prices it, and when the count is confirmed posts it as adjustment moves and as one entry. The pure part
// (differences, prices, the entry) is domain/stock-count.ts; this file reads the moves, asks for the entry through the proposal path and writes the moves.
// - finance.stock_count.create (R1): a draft with what was counted. The day must have come and be in a month the stock has not closed. The lines are fixed once it is made; a mistake is
//   put right by cancelling the draft (finance.stock_count.cancel) and counting again.
// - finance.stock.prepare_count (R1): a user asks to confirm a draft through kernel.proposal.request; this works out the differences and builds the entry as a general journal voucher
//   proposal. It writes nothing. An item that differs and has no cost to price it at is named (type a unit cost on its line); a count that differs nowhere has no entry to approve.
// - finance.stock.count_confirm (R3, proposal): runs only through kernel.proposal.approve (P10 four-eyes, P11 fresh MFA, P12 eligible approvers). It takes the entity's move lock, builds the
//   differences again and refuses a proposal they no longer match, posts the voucher like any NVK (journal-voucher.ts, stockCountId set), confirms the count and writes one adjustment move
//   per item that differs, with its value, in the same transaction. The database keeps a count from being confirmed without its voucher and an adjustment from a count that is not confirmed.
// - finance.stock_count.confirm_empty (R1): the confirmation of a count that differs from the books nowhere: nothing to post, nothing to move.
// A confirmed count is final and its adjustments are never reversed: a count that was wrong is put right by a new count. Money and quantities are decimal.js and decimal strings throughout.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  JOURNAL_VOUCHER_KIND,
  STOCK_COUNT_COMMAND,
  zStockCountCreate,
  zStockCountIdInput,
  zStockCountListInput,
  zStockCountPreviewInput,
  zStockCountProposal,
  type StockCount,
  type StockCountPreviewRow,
  type StockCountProposal,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { stampBooks } from './books-stamp.ts';
import { orgBookCurrency } from './book-currency.ts';
import { assertUsableAccounts } from './accounts.ts';
import { booksOn, lockBooks, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { journalVoucherProblems, journalVoucherTitle } from './domain/journal-voucher.ts';
import { stockMoveLockKey } from './domain/stock-close.ts';
import { surplusAmount } from './domain/stock-surplus.ts';
import { surplusSource } from './stock-surplus.ts';
import { SHORTAGE_NORM_ACCOUNT, SHORTAGE_OTHER_ACCOUNT, SURPLUS_ACCOUNT, countDescription, countDifferences, type CountItem, type CountLine, type CountResult } from './domain/stock-count.ts';
import { monthFigures, nextMonth, previousMonth } from './domain/stock-cost.ts';
import { postJournalVoucher } from './journal-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, dateLabel, periodLockedThrough } from './period-lock.ts';
import { writeStockMovesBatch, type StockMoveWrite } from './stock.ts';
import { readStockCostingMethod } from './stock-costing.ts';
import { validateLotForItem } from './stock-lot.ts';
import { closedMonths, costOf, movesUpTo, resolvePriorMoveContext } from './stock-report.ts';
import { loadWarehouseForRead, resolveWarehouseId } from './stock-warehouse.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const chunks = <T>(rows: readonly T[], size: number): T[][] => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));

interface CountHead {
  id: string;
  legal_entity_id: string;
  warehouse_id: string | null;
  count_date: string;
  status: 'draft' | 'confirmed' | 'cancelled';
  note: string | null;
  loss_norm_percent: string;
  created_at: Date | string;
  confirmed_at: Date | string | null;
  voucher_id: string | null;
}

interface LineRow {
  id: string;
  item_id: string;
  lot_id: string | null;
  counted_quantity: string;
  unit_cost: string | null;
}

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

// The count as the caller sees it (RLS); `lock` holds its row until the transaction ends, so a confirmation and a cancellation cannot both win.
async function loadCount(ctx: Ctx, countId: string, lock = false): Promise<{ head: CountHead; lines: LineRow[] }> {
  const { rows } = await sql<CountHead>`
    SELECT c.id::text AS id, c.legal_entity_id::text AS legal_entity_id, c.warehouse_id::text AS warehouse_id, c.count_date::text AS count_date, c.status, c.note, c.loss_norm_percent::text AS loss_norm_percent,
           c.created_at, c.confirmed_at, c.voucher_id::text AS voucher_id
    FROM ludy_finance.stock_count c
    WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${countId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}`.execute(ctx.trx);
  const head = rows[0];
  if (!head) throw new DomainError('STOCK_COUNT_NOT_FOUND', 404, 'Không tìm thấy lần kiểm kê này');
  const lines = await loadLines(ctx, [head.id]);
  return { head, lines: lines.get(head.id) ?? [] };
}

async function loadLines(ctx: Ctx, countIds: readonly string[]): Promise<Map<string, LineRow[]>> {
  const byCount = new Map<string, LineRow[]>();
  if (countIds.length === 0) return byCount;
  const { rows } = await sql<LineRow & { count_id: string }>`
    SELECT l.id::text AS id, l.count_id::text AS count_id, l.item_id::text AS item_id, l.lot_id::text AS lot_id, l.counted_quantity::text AS counted_quantity, l.unit_cost::text AS unit_cost
    FROM ludy_finance.stock_count_line l
    WHERE l.org_id = ${ctx.orgId}::uuid AND l.count_id = ANY (${[...countIds]}::uuid[])
    ORDER BY l.item_id, l.lot_id NULLS FIRST`.execute(ctx.trx);
  for (const row of rows) {
    const bucket = byCount.get(row.count_id);
    if (bucket) bucket.push(row);
    else byCount.set(row.count_id, [row]);
  }
  return byCount;
}

interface ItemRow {
  id: string;
  legal_entity_id: string;
  code: string;
  name: string;
  unit: string;
  stock_account: string;
  active: boolean;
  track_lots: boolean;
}

async function loadItems(ctx: Ctx, itemIds: readonly string[]): Promise<Map<string, ItemRow>> {
  const items = new Map<string, ItemRow>();
  if (itemIds.length === 0) return items;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.stock_item')
    .select(['id', 'legal_entity_id', 'code', 'name', 'unit', 'stock_account', 'active', 'track_lots'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [...itemIds])
    .execute();
  for (const row of rows) items.set(row.id, row);
  return items;
}

// The day a count is on has come (Vietnam's day, as the database holds it) and is in a month the stock has not closed.
async function assertOpenDate(ctx: Ctx, legalEntityId: string, countDate: string) {
  if (countDate > (await databaseToday(ctx.trx))) throw new DomainError('STOCK_COUNT_FUTURE', 422, 'Ngày kiểm kê chưa tới nên chưa kiểm kê được');
  const { rows } = await sql<{ one: number }>`
    SELECT 1 AS one FROM ludy_finance.stock_period p
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.legal_entity_id = ${legalEntityId}::uuid AND p.period_month >= pg_catalog.date_trunc('month', ${countDate}::date)::date
    LIMIT 1`.execute(ctx.trx);
  if (rows[0]) throw new DomainError('STOCK_COUNT_CLOSED', 409, `Tháng của ngày ${dateLabel(countDate)} đã đóng sổ kho nên không kiểm kê được; hãy kiểm kê vào một ngày của tháng đang mở`);
}

// A count dated earlier than an already-confirmed count of any overlapping item would adjust and re-count the same difference (#2682 N1).
async function assertCountOrderFor(
  ctx: Ctx,
  legalEntityId: string,
  countDate: string,
  target: { countId: string } | { itemIds: readonly string[] },
) {
  if ('itemIds' in target && target.itemIds.length === 0) return;
  const itemMatch =
    'countId' in target
      ? sql`l2.item_id IN (
            SELECT l.item_id FROM ludy_finance.stock_count_line l
            WHERE l.org_id = ${ctx.orgId}::uuid
              AND l.legal_entity_id = ${legalEntityId}::uuid
              AND l.count_id = ${target.countId}::uuid
          ) AND c2.id <> ${target.countId}::uuid`
      : sql`l2.item_id = ANY (${[...target.itemIds]}::uuid[])`;
  const { rows } = await sql<{ count_date: string }>`
    SELECT c2.count_date::text AS count_date
    FROM ludy_finance.stock_count_line l2
    JOIN ludy_finance.stock_count c2 ON c2.org_id = l2.org_id AND c2.id = l2.count_id
    WHERE l2.org_id = ${ctx.orgId}::uuid
      AND l2.legal_entity_id = ${legalEntityId}::uuid
      AND c2.legal_entity_id = ${legalEntityId}::uuid
      AND c2.status = 'confirmed'
      AND c2.count_date > ${countDate}::date
      AND ${itemMatch}
    ORDER BY c2.count_date DESC
    LIMIT 1`.execute(ctx.trx);
  if (rows[0]) {
    throw new DomainError(
      'STOCK_COUNT_ORDER',
      409,
      `Đã có lần kiểm kê ngày ${dateLabel(rows[0].count_date)} được xác nhận sau ngày ${dateLabel(countDate)} cho mặt hàng trong phiếu này`,
    );
  }
}

async function assertCountOrder(ctx: Ctx, legalEntityId: string, countId: string, countDate: string) {
  return assertCountOrderFor(ctx, legalEntityId, countDate, { countId });
}

// What the books hold of each item of the entity on `countDate` (scoped to `warehouseId` when provided): the quantity and the entity-wide provisional average cost up to the day.
// An item with no move and no balance is not in the map (it holds nothing).
async function bookFigures(
  ctx: Ctx,
  legalEntityId: string,
  countDate: string,
  warehouseId?: string | null,
): Promise<Map<string, { bookQuantity: string; averageCost: string | null }>> {
  const month = countDate.slice(0, 7);
  const closed = await closedMonths(ctx, previousMonth(month), legalEntityId);
  const last = closed.lastByEntity.get(legalEntityId);
  const method = await readStockCostingMethod(ctx, legalEntityId, Number(month.slice(0, 4)));
  const moves = (await movesUpTo(ctx, month, { legalEntityId, ...(last === undefined ? {} : { from: `${nextMonth(last)}-01` }) })).filter((m) => m.move_date <= countDate);
  const priorCtx =
    last !== undefined
      ? await resolvePriorMoveContext(ctx, moves)
      : { unitCostsByItem: new Map(), returnsByItem: new Map() };
  const byItem = new Map<string, typeof moves>();
  for (const move of moves) {
    const bucket = byItem.get(move.item_id);
    if (bucket) bucket.push(move);
    else byItem.set(move.item_id, [move]);
  }
  let whQtyByItem: Map<string, string> | null = null;
  if (warehouseId) {
    const wh = await loadWarehouseForRead(ctx, warehouseId, legalEntityId);
    const { rows } = await sql<{ item_id: string; qty: string }>`
      SELECT m.item_id::text AS item_id, coalesce(pg_catalog.sum(m.quantity), 0)::text AS qty
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${legalEntityId}::uuid
        AND m.move_date <= ${countDate}::date
        AND ${wh.isDefault ? sql`(m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)` : sql`m.warehouse_id = ${wh.id}::uuid`}
      GROUP BY m.item_id`.execute(ctx.trx);
    whQtyByItem = new Map(rows.map((r) => [r.item_id, money(r.qty).toFixed()]));
  }
  const figures = new Map<string, { bookQuantity: string; averageCost: string | null }>();
  const ids = new Set<string>([...byItem.keys(), ...closed.snapshots.keys(), ...(whQtyByItem ? whQtyByItem.keys() : [])]);
  for (const itemId of ids) {
    const snapshot = closed.snapshots.get(itemId);
    const own = byItem.get(itemId) ?? [];
    const opening = snapshot ? { quantity: snapshot.closing_quantity, value: snapshot.closing_value } : undefined;
    const openingLayers = method === 'fifo' && last !== undefined ? closed.layers.get(itemId) : undefined;
    const entityQuantity = own.reduce((sum, m) => sum.plus(money(m.quantity)), money(snapshot ? snapshot.closing_quantity : '0'));
    const priorForItem = priorCtx.unitCostsByItem.get(itemId);
    const priorReturnsForItem = priorCtx.returnsByItem.get(itemId);
    const hasPriorReturns = priorForItem !== undefined && priorForItem.size > 0;
    const inMonthIds = new Set(own.filter((m) => m.move_date.slice(0, 7) === month).map((m) => m.id));
    const hasCrossPeriodReturn =
      hasPriorReturns ||
      own.some((m) => {
        if (m.value !== null || m.is_transfer_move || m.move_date.slice(0, 7) !== month) return false;
        if (!money(m.quantity).greaterThan(0)) return false;
        const refId = m.return_of_move_id ?? m.reverses_move_id;
        return refId !== null && !inMonthIds.has(refId);
      });
    const fig = monthFigures(own.map(costOf), month, {
      method,
      ...(opening ? { opening } : {}),
      ...(openingLayers ? { openingLayers } : {}),
      ...(hasPriorReturns ? { priorMoveUnitCosts: priorForItem } : {}),
      ...(priorReturnsForItem && priorReturnsForItem.size > 0 ? { priorMoveReturns: priorReturnsForItem } : {}),
    });
    // When cross-period returns (whether the prior month is closed or still open) sit in an open FIFO
    // or moving-average month alongside different-cost layers, value stock-count differences at on-hand
    // average cost (closingValue / closingQuantity) so a shortage never writes off more than on-hand value.
    let average: string | null = fig?.unitCost ?? null;
    if (hasCrossPeriodReturn && method !== 'monthly_weighted_average' && fig && fig.unitCost !== null) {
      const closingQty = money(fig.closingQuantity);
      const closingVal = money(fig.closingValue);
      if (closingQty.greaterThan(0) && closingVal.greaterThanOrEqualTo(0)) {
        const text = closingVal.dividedBy(closingQty).toDecimalPlaces(6).toFixed();
        average = text === '-0' ? '0' : text;
      }
    }
    const bookQuantity = whQtyByItem ? (whQtyByItem.get(itemId) ?? '0') : entityQuantity.toFixed();
    figures.set(itemId, { bookQuantity, averageCost: average });
  }
  return figures;
}

interface Built {
  head: CountHead;
  worked: CountResult;
  // SHA-256 of the canonical figures of every line, in item order: what makes a proposal stale when one changed.
  hash: string;
}

function fingerprint(result: CountResult, lines: readonly LineRow[]): string {
  const rows = result.lines.map((l, idx) => [
    l.itemId,
    lines[idx]?.lot_id ?? null,
    l.bookQuantity,
    l.countedQuantity,
    l.difference,
    l.unitCost,
    l.value,
    l.withinNorm,
  ]);
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

async function buildCount(
  ctx: Ctx,
  head: CountHead,
  lines: readonly LineRow[],
  books?: Map<string, { bookQuantity: string; averageCost: string | null }>,
  preloadedItems?: Map<string, ItemRow>,
  bookCurrency?: string,
): Promise<Built> {
  const currency = bookCurrency ?? (await orgBookCurrency(ctx));
  const figures = books ?? (await bookFigures(ctx, head.legal_entity_id, head.count_date, head.warehouse_id));
  const items = preloadedItems ?? (await loadItems(ctx, lines.map((l) => l.item_id)));
  const lotIds = [...new Set(lines.map((l) => l.lot_id).filter((id): id is string => id !== null))];
  let lotQtyById: Map<string, string> | null = null;
  if (lotIds.length > 0) {
    const wh = head.warehouse_id ? await loadWarehouseForRead(ctx, head.warehouse_id, head.legal_entity_id) : null;
    const { rows } = await sql<{ lot_id: string; qty: string }>`
      SELECT m.lot_id::text AS lot_id, coalesce(pg_catalog.sum(m.quantity), 0)::text AS qty
      FROM ludy_finance.stock_move m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${head.legal_entity_id}::uuid
        AND m.lot_id = ANY (${lotIds}::uuid[])
        AND m.move_date <= ${head.count_date}::date
        ${
          wh
            ? wh.isDefault
              ? sql`AND (m.warehouse_id = ${wh.id}::uuid OR m.warehouse_id IS NULL)`
              : sql`AND m.warehouse_id = ${wh.id}::uuid`
            : sql``
        }
      GROUP BY m.lot_id`.execute(ctx.trx);
    lotQtyById = new Map(rows.map((r) => [r.lot_id, money(r.qty).toFixed()]));
  }
  const inputs: CountItem[] = lines.map((line) => {
    const item = items.get(line.item_id);
    if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
    const book = figures.get(line.item_id);
    const bookQuantity = line.lot_id !== null ? (lotQtyById?.get(line.lot_id) ?? '0') : (book?.bookQuantity ?? '0');
    return {
      itemId: item.id,
      code: item.code,
      name: item.name,
      unit: item.unit,
      stockAccount: item.stock_account,
      bookQuantity,
      averageCost: book?.averageCost ?? null,
      countedQuantity: line.counted_quantity,
      unitCost: line.unit_cost,
    };
  });
  const regime = regimeOf(await booksOn(ctx, head.legal_entity_id, head.count_date));
  const countAccounts = isInternationalRegime(regime)
    ? {
        shortageNorm: accountFor(regime, 'cost_of_goods_sold'),
        shortageOther: accountFor(regime, 'other_receivables'),
        surplus: accountFor(regime, 'other_payables'),
      }
    : {
        shortageNorm: SHORTAGE_NORM_ACCOUNT,
        shortageOther: SHORTAGE_OTHER_ACCOUNT,
        surplus: SURPLUS_ACCOUNT,
      };
  const result = countDifferences(inputs, head.loss_norm_percent, currency, countAccounts);
  return { head, worked: result, hash: fingerprint(result, lines) };
}

async function assertLedgerOpen(ctx: QueryContext, countDate: string, legalEntityId: string) {
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && countDate <= lockedThrough) {
    throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(countDate)}`, { lockedThrough, entryDate: countDate });
  }
}

// The entry is checked the way a voucher entered by hand is, when it is asked for and again when it is posted.
async function assertPostable(ctx: QueryContext, built: Built) {
  const lines = built.worked.entry.map((l) => ({ account: l.account, partyId: null, debit: l.debit, credit: l.credit }));
  const problems = journalVoucherProblems(lines);
  if (problems.length > 0) throw new DomainError('STOCK_COUNT_UNSUPPORTED', 422, 'Không lập được bút toán chênh lệch kiểm kê: bút toán không hợp lệ', { problems });
  await assertUsableAccounts(ctx, lines.map((l) => l.account), { legalEntityId: built.head.legal_entity_id, date: built.head.count_date });
}

function proposalOf(built: Built): StockCountProposal {
  const payload = {
    date: built.head.count_date,
    description: countDescription(built.head.count_date),
    lines: built.worked.entry.map((l) => ({ account: l.account, party: null, debit: l.debit, credit: l.credit })),
    total: built.worked.total,
    countId: built.head.id,
    lineCount: built.worked.lines.length,
    figuresHash: built.hash,
    legalEntityId: built.head.legal_entity_id,
  };
  const parsed = zStockCountProposal.safeParse(payload);
  if (!parsed.success) {
    throw new DomainError('STOCK_COUNT_UNSUPPORTED', 422, 'Không lập được bút toán chênh lệch kiểm kê: quá nhiều tài khoản hoặc có số tiền lẻ dưới 1 đồng', {
      fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
    });
  }
  return parsed.data;
}

const sameProposal = (a: StockCountProposal, b: StockCountProposal) =>
  a.date === b.date &&
  a.description === b.description &&
  a.total === b.total &&
  a.countId === b.countId &&
  a.lineCount === b.lineCount &&
  a.figuresHash === b.figuresHash &&
  JSON.stringify(a.lines.map((l) => [l.account, l.debit, l.credit])) === JSON.stringify(b.lines.map((l) => [l.account, l.debit, l.credit]));

// Takes the entity's move lock alone: a confirmation waits for the moves being written, and the moves that come after wait for it, so the books it reads are the books it adjusts.
async function lockEntityMoves(ctx: CommandContext, legalEntityId: string) {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${stockMoveLockKey(ctx.orgId, legalEntityId)}, 0))`.execute(ctx.trx);
}

function requireDraft(head: CountHead) {
  if (head.status !== 'draft') throw new DomainError('STOCK_COUNT_NOT_DRAFT', 409, 'Lần kiểm kê này đã được xác nhận hoặc đã hủy');
}

export const createStockCount = defineCommand({
  name: 'finance.stock_count.create',
  input: zStockCountCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertOpenDate(ctx, legalEntityId, input.countDate);
    const keys = input.lines.map((l) => `${l.itemId}:${l.lotId ?? ''}`);
    if (new Set(keys).size !== keys.length) throw new DomainError('STOCK_COUNT_DUPLICATE_ITEM', 409, 'Một mặt hàng (hoặc một lô hàng) chỉ có một dòng trong lần kiểm kê');
    const ids = [...new Set(input.lines.map((l) => l.itemId))];
    const items = await loadItems(ctx, ids);
    const validatedLines: Array<{ itemId: string; lotId: string | null; countedQuantity: string; unitCost: string | null }> = [];
    for (const line of input.lines) {
      const item = items.get(line.itemId);
      if (!item) throw new DomainError('STOCK_ITEM_NOT_FOUND', 404, 'Không tìm thấy mặt hàng này');
      if (item.legal_entity_id !== legalEntityId) throw new DomainError('STOCK_COUNT_ITEM_ENTITY', 422, 'Mặt hàng và lần kiểm kê thuộc hai pháp nhân khác nhau');
      if (!item.active) throw new DomainError('STOCK_COUNT_ITEM_INACTIVE', 409, 'Mặt hàng này đã ngừng dùng; hãy bật lại trước khi kiểm kê');
      const lotId = await validateLotForItem(ctx, item, line.lotId);
      validatedLines.push({ itemId: line.itemId, lotId, countedQuantity: line.countedQuantity, unitCost: line.unitCost ?? null });
    }
    await assertCountOrderFor(ctx, legalEntityId, input.countDate, { itemIds: ids });
    const warehouseId = await resolveWarehouseId(ctx, legalEntityId, input.warehouseId);
    const head = await ctx.trx
      .insertInto('ludy_finance.stock_count')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        warehouse_id: warehouseId,
        count_date: input.countDate,
        note: input.note?.trim() ? input.note.trim() : null,
        loss_norm_percent: input.lossNormPercent,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const batch of chunks(validatedLines, 500)) {
      await ctx.trx
        .insertInto('ludy_finance.stock_count_line')
        .values(batch.map((l) => ({ org_id: ctx.orgId, count_id: head.id, item_id: l.itemId, lot_id: l.lotId, counted_quantity: l.countedQuantity, unit_cost: l.unitCost })))
        .execute();
    }
    ctx.audit({ count_id: head.id, lines: input.lines.length, legal_entity_id: legalEntityId, ...(warehouseId ? { warehouse_id: warehouseId } : {}), count_date: input.countDate });
    return { id: head.id };
  },
});

export const cancelStockCount = defineCommand({
  name: 'finance.stock_count.cancel',
  input: zStockCountIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, { countId }) => {
    const { head } = await loadCount(ctx, countId, true);
    requireDraft(head);
    await ctx.trx.updateTable('ludy_finance.stock_count').set({ status: 'cancelled' }).where('org_id', '=', ctx.orgId).where('id', '=', head.id).execute();
    ctx.audit({ count_id: head.id });
    return { id: head.id };
  },
});

export const confirmEmptyStockCount = defineCommand({
  name: 'finance.stock_count.confirm_empty',
  input: zStockCountIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, { countId }) => {
    const { head, lines } = await loadCount(ctx, countId, true);
    requireDraft(head);
    await lockEntityMoves(ctx, head.legal_entity_id);
    await assertOpenDate(ctx, head.legal_entity_id, head.count_date);
    await assertCountOrder(ctx, head.legal_entity_id, head.id, head.count_date);
    const built = await buildCount(ctx, head, lines);
    if (built.worked.lines.some((l) => !money(l.difference).isZero())) {
      throw new DomainError('STOCK_COUNT_HAS_DIFFERENCE', 409, 'Lần kiểm kê này có chênh lệch so với sổ; hãy gửi đề xuất xác nhận để chủ sở hữu hoặc quản trị viên duyệt');
    }
    await ctx.trx
      .updateTable('ludy_finance.stock_count')
      .set({ status: 'confirmed', confirmed_by: ctx.actor.type === 'user' ? ctx.actor.userId : null, confirmed_at: sql<Date>`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', head.id)
      .execute();
    ctx.audit({ count_id: head.id, lines: lines.length, adjusted: 0 });
    return { id: head.id };
  },
});

export const prepareStockCount = defineCommand({
  name: 'finance.stock.prepare_count',
  input: zStockCountIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, { countId }) => {
    const { head, lines } = await loadCount(ctx, countId);
    requireDraft(head);
    await assertOpenDate(ctx, head.legal_entity_id, head.count_date);
    await assertCountOrder(ctx, head.legal_entity_id, head.id, head.count_date);
    const bookCurrency = await orgBookCurrency(ctx);
    const built = await buildCount(ctx, head, lines, undefined, undefined, bookCurrency);
    if (built.worked.unpriced.length > 0) {
      const named = built.worked.unpriced.slice(0, 5).map((u) => u.code).join(', ');
      throw new DomainError(
        'STOCK_COUNT_UNPRICED',
        422,
        `Mặt hàng ${named}${built.worked.unpriced.length > 5 ? '…' : ''} có chênh lệch nhưng chưa có giá vốn để tính giá trị; hãy hủy lần kiểm kê nháp này và kiểm kê lại, nhập đơn giá vốn cho mặt hàng`,
        { items: built.worked.unpriced.slice(0, 50).map((u) => ({ itemId: u.itemId, code: u.code })), count: built.worked.unpriced.length },
      );
    }
    if (built.worked.entry.length === 0) {
      throw new DomainError('STOCK_COUNT_NO_DIFFERENCE', 422, 'Lần kiểm kê này không chênh lệch so với sổ nên không có bút toán để duyệt; hãy xác nhận trực tiếp');
    }
    await assertLedgerOpen(ctx, head.count_date, head.legal_entity_id);
    await assertPostable(ctx, built);
    const payload = proposalOf(built);
    return { kind: JOURNAL_VOUCHER_KIND, command: STOCK_COUNT_COMMAND, title: journalVoucherTitle(payload, bookCurrency), payload: await stampBooks(ctx, payload) };
  },
});

export const confirmStockCount = defineCommand({
  name: STOCK_COUNT_COMMAND,
  input: z.object({ payload: zStockCountProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: JOURNAL_VOUCHER_KIND,
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const { head, lines } = await loadCount(ctx, payload.countId, true);
    requireDraft(head);
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
    if (legalEntityId !== head.legal_entity_id) throw new DomainError('STOCK_COUNT_STALE', 409, 'Đề xuất không còn khớp lần kiểm kê; hãy từ chối đề xuất này và lập lại');
    await lockEntityMoves(ctx, legalEntityId);
    // The books are read under the entity's lock: a switch of regime cannot commit between the chart read below and this posting's commit.
    await lockBooks(ctx, legalEntityId);
    await assertOpenDate(ctx, legalEntityId, head.count_date);
    await assertCountOrder(ctx, legalEntityId, head.id, head.count_date);
    const built = await buildCount(ctx, head, lines);
    await assertLedgerOpen(ctx, head.count_date, legalEntityId);
    await assertPostable(ctx, built);
    // The differences are worked out again from the books as they read now; a move written since the proposal was made changes them, and the proposal is refused rather than adjusting
    // stock by a difference that is no longer there.
    if (built.worked.unpriced.length > 0 || built.worked.entry.length === 0 || !sameProposal(proposalOf(built), payload)) {
      throw new DomainError('STOCK_COUNT_STALE', 409, `Số liệu kho đã thay đổi từ khi lập đề xuất xác nhận kiểm kê ngày ${dateLabel(head.count_date)}; hãy từ chối đề xuất này và lập lại`);
    }
    const posted = await postJournalVoucher(ctx, { ...payload, legalEntityId }, null, null, head.id);
    await ctx.trx
      .updateTable('ludy_finance.stock_count')
      .set({ status: 'confirmed', confirmed_by: ctx.actor.type === 'user' ? ctx.actor.userId : null, confirmed_at: sql<Date>`pg_catalog.now()`, voucher_id: posted.voucherId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', head.id)
      .execute();
    const adjustmentMoves: StockMoveWrite[] = [];
    for (let i = 0; i < built.worked.lines.length; i += 1) {
      const line = built.worked.lines[i]!;
      const rawLine = lines[i]!;
      if (money(line.difference).isZero()) continue;
      adjustmentMoves.push({
        itemId: line.itemId,
        date: head.count_date,
        quantity: line.difference,
        warehouseId: head.warehouse_id,
        lotId: rawLine.lot_id,
        source: { type: 'count', countLineId: rawLine.id, amount: line.value },
      });
    }
    await writeStockMovesBatch(ctx, adjustmentMoves);
    const adjusted = adjustmentMoves.length;
    ctx.audit({ count_id: head.id, lines: lines.length, adjusted, total: built.worked.total, legal_entity_id: legalEntityId });
    return { ...posted, countId: head.id };
  },
});

// The items of an entity with what the books hold of each on the day, to count against: the active items, in code order.
export const previewStockCount = defineQuery({
  name: 'finance.stock_count.preview',
  input: zStockCountPreviewInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockCountPreviewRow[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertOpenDate(ctx, legalEntityId, input.countDate);
    const items = await ctx.trx
      .selectFrom('ludy_finance.stock_item')
      .select(['id', 'code', 'name', 'unit'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .orderBy('code')
      .execute();
    const books = await bookFigures(ctx, legalEntityId, input.countDate, input.warehouseId);
    return items.map((item) => ({ itemId: item.id, code: item.code, name: item.name, unit: item.unit, bookQuantity: money(books.get(item.id)?.bookQuantity ?? '0').toFixed(), averageCost: books.get(item.id)?.averageCost ?? null }));
  },
});

const iso = (value: Date | string) => new Date(value).toISOString();

async function surplusStandingBatch(
  ctx: Ctx,
  countIds: readonly string[],
): Promise<Map<string, { voucherId: string | null; proposalId: string | null }>> {
  const result = new Map<string, { voucherId: string | null; proposalId: string | null }>();
  if (countIds.length === 0) return result;
  const { rows: vouchers } = await sql<{ id: string; surplus_count_id: string }>`
    SELECT v.id::text AS id, v.surplus_count_id::text AS surplus_count_id
    FROM ludy_finance.journal_voucher v
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.surplus_count_id = ANY (${[...countIds]}::uuid[])`.execute(ctx.trx);
  const { rows: proposals } = await sql<{ id: string; surplus_count_id: string | null }>`
    SELECT p.id::text AS id, p.payload->>'surplusCountId' AS surplus_count_id
    FROM ludy_kernel.proposal p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.kind = ${JOURNAL_VOUCHER_KIND}
      AND p.status IN ('pending', 'approved')
      AND p.payload->>'surplusCountId' = ANY (${[...countIds]}::text[])
    ORDER BY p.created_at ASC, p.id ASC`.execute(ctx.trx);
  const voucherByCount = new Map<string, string>();
  for (const v of vouchers) {
    if (!voucherByCount.has(v.surplus_count_id)) voucherByCount.set(v.surplus_count_id, v.id);
  }
  const proposalByCount = new Map<string, string>();
  for (const p of proposals) {
    if (p.surplus_count_id && !proposalByCount.has(p.surplus_count_id)) {
      proposalByCount.set(p.surplus_count_id, p.id);
    }
  }
  for (const id of countIds) {
    result.set(id, {
      voucherId: voucherByCount.get(id) ?? null,
      proposalId: proposalByCount.get(id) ?? null,
    });
  }
  return result;
}

// The counts, newest first. A draft is worked out from the books as they read now; a confirmed count shows what its adjustments made; a cancelled one shows what was counted.
export const listStockCounts = defineQuery({
  name: 'finance.stock_count.list',
  input: zStockCountListInput,
  access: ALL,
  handler: async (ctx, input): Promise<StockCount[]> => {
    const { rows } = await sql<CountHead>`
      SELECT c.id::text AS id, c.legal_entity_id::text AS legal_entity_id, c.warehouse_id::text AS warehouse_id, c.count_date::text AS count_date, c.status, c.note, c.loss_norm_percent::text AS loss_norm_percent,
             c.created_at, c.confirmed_at, c.voucher_id::text AS voucher_id
      FROM ludy_finance.stock_count c
      WHERE c.org_id = ${ctx.orgId}::uuid AND (${input.legalEntityId ?? null}::uuid IS NULL OR c.legal_entity_id = ${input.legalEntityId ?? null}::uuid)
      ORDER BY c.count_date DESC, c.id DESC
      LIMIT ${input.limit ?? 30}`.execute(ctx.trx);
    const lineRows = await loadLines(ctx, rows.map((r) => r.id));
    const allLines = [...lineRows.values()].flat();
    const items = await loadItems(ctx, [...new Set(allLines.map((l) => l.item_id))]);
    // What the adjustments of the confirmed counts made, by line.
    const confirmedLineIds = rows.filter((r) => r.status === 'confirmed').flatMap((r) => (lineRows.get(r.id) ?? []).map((l) => l.id));
    const adjustments = new Map<string, { quantity: string; amount: string }>();
    if (confirmedLineIds.length > 0) {
      const { rows: moves } = await sql<{ count_line_id: string; quantity: string; amount: string }>`
        SELECT m.count_line_id::text AS count_line_id, m.quantity::text AS quantity, m.amount::text AS amount
        FROM ludy_finance.stock_move m WHERE m.org_id = ${ctx.orgId}::uuid AND m.count_line_id = ANY (${confirmedLineIds}::uuid[])`.execute(ctx.trx);
      for (const m of moves) adjustments.set(m.count_line_id, { quantity: m.quantity, amount: m.amount });
    }
    // The surplus of each confirmed count (what its adjustments brought in), and the voucher that resolved it or the proposal of one that waits (#3712 slice 2a).
    const confirmedCountIds = rows.filter((r) => r.status === 'confirmed').map((r) => r.id);
    const resolutions = await surplusStandingBatch(ctx, confirmedCountIds);
    const bookCurrency = await orgBookCurrency(ctx);
    const books = new Map<string, Awaited<ReturnType<typeof bookFigures>>>();
    const out: StockCount[] = [];
    for (const head of rows) {
      const lines = lineRows.get(head.id) ?? [];
      let shown: CountLine[];
      if (head.status === 'draft') {
        const key = `${head.legal_entity_id}|${head.count_date}|${head.warehouse_id ?? ''}`;
        let figures = books.get(key);
        if (!figures) {
          figures = await bookFigures(ctx, head.legal_entity_id, head.count_date, head.warehouse_id);
          books.set(key, figures);
        }
        shown = (await buildCount(ctx, head, lines, figures, items, bookCurrency)).worked.lines;
      } else {
        shown = lines.map((line) => {
          const item = items.get(line.item_id);
          const adjustment = adjustments.get(line.id);
          const difference = adjustment ? money(adjustment.quantity) : money(0);
          const counted = money(line.counted_quantity);
          return {
            itemId: line.item_id,
            code: item?.code ?? '',
            name: item?.name ?? '',
            unit: item?.unit ?? '',
            stockAccount: item?.stock_account ?? '',
            // A cancelled count made no adjustment: it shows what was counted and nothing of the books.
            bookQuantity: head.status === 'cancelled' ? '' : counted.minus(difference).toFixed(),
            countedQuantity: counted.toFixed(),
            difference: difference.toFixed(),
            unitCost: adjustment ? money(adjustment.amount).abs().dividedBy(difference.abs()).toDecimalPlaces(4).toFixed() : null,
            value: adjustment ? money(adjustment.amount).toFixed() : '0',
            withinNorm: '0',
          };
        });
      }
      out.push({
        id: head.id,
        legalEntityId: head.legal_entity_id,
        warehouseId: head.warehouse_id,
        countDate: head.count_date,
        status: head.status,
        note: head.note,
        lossNormPercent: money(head.loss_norm_percent).toFixed(),
        createdAt: iso(head.created_at),
        confirmedAt: head.confirmed_at === null ? null : iso(head.confirmed_at),
        voucherId: head.voucher_id,
        surplus: head.status === 'confirmed' ? surplusAmount(shown.map((l) => ({ amount: l.value })), bookCurrency) : '0',
        surplusVoucherId: resolutions.get(head.id)?.voucherId ?? null,
        surplusProposalId: resolutions.get(head.id)?.proposalId ?? null,
        lines: shown.map((l, idx) => ({
          itemId: l.itemId,
          lotId: lines[idx]?.lot_id ?? null,
          code: l.code,
          name: l.name,
          unit: l.unit,
          countedQuantity: l.countedQuantity,
          bookQuantity: l.bookQuantity,
          difference: l.difference,
          unitCost: l.unitCost,
          value: l.value,
          withinNorm: l.withinNorm,
        })),
      });
    }
    return out;
  },
});

export const stockCountCommands = [createStockCount, cancelStockCount, confirmEmptyStockCount, prepareStockCount, confirmStockCount];
export const stockCountQueries = [previewStockCount, listStockCounts, surplusSource];
