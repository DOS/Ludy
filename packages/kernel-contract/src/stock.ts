// SPDX-License-Identifier: AGPL-3.0-only
// Items of stock, the names a source uses for them, and the moves of stock (#2512, ADR-0045 point 1): the shapes the finance commands and the "Hàng hóa" screen
// share. Quantities and amounts are decimal strings, never numbers. A move is append-only: a correction is a reversing move.
import { z } from 'zod';
import { zId, zJournalVoucherProposal, zLocalDate } from './schemas.ts';

export const STOCK_ITEM_KINDS = ['goods'] as const;
export const STOCK_TRADES = ['goods', 'services', 'catering', 'digital_content', 'asset_rental_agents', 'property_rental', 'other'] as const;
export type StockTradeKey = (typeof STOCK_TRADES)[number];
export const STOCK_MOVE_SOURCES = ['document_line', 'manual', 'manual_return', 'reversal', 'order_line', 'count', 'crm_order_line', 'sale_return', 'transfer'] as const;
export type StockMoveSourceKey = (typeof STOCK_MOVE_SOURCES)[number];

// A signed decimal quantity with at most six decimals, not zero.
export const zStockQuantity = z.string().regex(/^-?(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/).refine((v) => !/^-?0(?:\.0+)?$/.test(v), 'not zero');

export const zStockItemInput = z.strictObject({
  // Left out to make an item; set to edit one (its code and entity then stay as they are).
  itemId: zId.nullable(),
  legalEntityId: zId.nullable(),
  code: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/),
  name: z.string().trim().min(1).max(300),
  unit: z.string().trim().min(1).max(30),
  // The chart account the item is booked to (156 for goods, or a sub-account of it).
  stockAccount: z.string().trim().regex(/^[0-9]{3,10}(\.[A-Z0-9]{1,20})?$/),
  trade: z.enum(STOCK_TRADES),
  // Opt-in lot and expiry tracking (#7042, default false; zero friction for items that do not opt in).
  trackLots: z.boolean().optional(),
});
export type StockItemInput = z.infer<typeof zStockItemInput>;

export const zStockItem = z.object({
  id: zId,
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  kind: z.enum(STOCK_ITEM_KINDS),
  stockAccount: z.string(),
  trade: z.enum(STOCK_TRADES),
  active: z.boolean(),
  trackLots: z.boolean(),
  // The sum of the item's moves (a decimal string); negative is allowed and shown as a warning.
  onHand: z.string(),
  // How many moves the item has: an item with moves keeps its unit and account.
  moves: z.number().int(),
});
export type StockItem = z.infer<typeof zStockItem>;

// Server-backed search and offset pagination for the stock item catalog (#8440, #8505).
export const STOCK_ITEM_LIST_SEARCH_MAX = 120;
export const STOCK_ITEM_LIST_LIMIT_MAX = 1000;
export const STOCK_ITEM_LIST_OFFSET_MAX = 100_000;
export const STOCK_ITEM_LIST_IDS_MAX = 50;
export const zStockItemListInput = z.strictObject({
  legalEntityId: zId.optional(),
  includeInactive: z.boolean().optional(),
  ids: z.array(zId).min(1).max(STOCK_ITEM_LIST_IDS_MAX).optional(),
  search: z.string().trim().max(STOCK_ITEM_LIST_SEARCH_MAX).optional(),
  limit: z.number().int().min(1).max(STOCK_ITEM_LIST_LIMIT_MAX).optional(),
  offset: z.number().int().min(0).max(STOCK_ITEM_LIST_OFFSET_MAX).optional(),
});
export type StockItemListInput = z.infer<typeof zStockItemListInput>;

// How many of the item's units one of the source's is (a carton of 12), a decimal string above zero.
export const zStockFactor = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,6})?$/)
  .refine((value) => /[1-9]/.test(value), 'above zero');

export const zStockAliasTeach = z.strictObject({
  itemId: zId,
  source: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  // The name as the source writes it, or the SKU; the server normalizes it.
  key: z.string().trim().min(1).max(300),
  factor: zStockFactor,
  // The unit of the source the factor was taught in: the name matches a line in that unit only.
  unit: z.string().trim().min(1).max(40).optional(),
});
export type StockAliasTeach = z.infer<typeof zStockAliasTeach>;

// The names taught to one item (#7467), newest first, at most STOCK_ALIAS_LIST_MAX: the key is stored normalized, the unit is the one the factor was taught in (null: any).
export const STOCK_ALIAS_LIST_MAX = 200;
export const zStockAliasListInput = z.strictObject({ itemId: zId });
export const zStockAlias = z.strictObject({
  id: zId,
  itemId: zId,
  source: z.string(),
  key: z.string(),
  factor: z.string(),
  unit: z.string().nullable(),
  createdAt: z.string(),
});
export type StockAlias = z.infer<typeof zStockAlias>;

export const zStockMove = z.object({
  id: zId,
  itemId: zId,
  legalEntityId: zId,
  warehouseId: zId.nullable().optional(),
  lotId: zId.nullable().optional(),
  date: z.string(),
  quantity: z.string(),
  source: z.enum(STOCK_MOVE_SOURCES),
  documentId: zId.nullable(),
  lineNo: z.number().int().nullable(),
  reversesMoveId: zId.nullable(),
  // Reversed by another move already.
  reversed: z.boolean(),
  // A return (source `sale_return`): the sale's stock-out it gave back (#3712).
  returnOfMoveId: zId.nullable(),
  // For a stock-out of a sale: how much of it can still be returned (what was sold less the returns not undone); '0' when it is not a sale move, is reversed, or is returned in full.
  returnable: z.string(),
  // True for an opening stock move recorded when the books begin (#6762).
  isOpening: z.boolean(),
});
export type StockMove = z.infer<typeof zStockMove>;

// The partial return of a sale's goods (#3712 slice 1): the sale's stock-out and a positive quantity, at most what is still returnable.
export const zStockMoveReturn = z.strictObject({
  moveId: zId,
  quantity: zStockQuantity.refine((v) => !v.startsWith('-'), 'a return is a positive quantity'),
});
export type StockMoveReturn = z.infer<typeof zStockMoveReturn>;

// The correction of a stock move (#2618 L3): the reason is required, so the audit trail of the stock book says why a move was undone, not only who undid it.
export const STOCK_REVERSE_REASON_MAX = 500;
export const zStockMoveReverse = z.strictObject({ moveId: zId, reason: z.string().trim().min(1).max(STOCK_REVERSE_REASON_MAX) });
export type StockMoveReverse = z.infer<typeof zStockMoveReverse>;

export const zStockMoveRecord = z.strictObject({
  itemId: zId,
  date: zLocalDate,
  quantity: zStockQuantity,
  warehouseId: zId.nullable().optional(),
  lotId: zId.nullable().optional(),
  // Optional original manual stock-out move being partially or fully returned (#11659).
  returnOfMoveId: zId.nullable().optional(),
});
export type StockMoveRecord = z.infer<typeof zStockMoveRecord>;

export const zStockUnassignedInput = z.strictObject({ legalEntityId: zId.optional(), limit: z.number().int().min(1).max(500).optional() });

// A goods line of a posted document that moved no stock: it matched no item by code or by a taught name ("Chua gan hang").
export const zStockUnassignedLine = z.object({
  documentId: zId,
  lineNo: z.number().int(),
  legalEntityId: zId,
  direction: z.enum(['purchase', 'sale']),
  invoiceDate: z.string(),
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string(),
});
export type StockUnassignedLine = z.infer<typeof zStockUnassignedLine>;

// Assigns a line to an item: writes its move and, unless told not to, teaches the line's name as an alias of the item with the factor.
export const zStockAssign = z.strictObject({
  documentId: zId,
  lineNo: z.number().int().positive(),
  itemId: zId,
  factor: zStockFactor.default('1'),
  teach: z.boolean().default(true),
  warehouseId: zId.nullable().optional(),
});
export type StockAssign = z.infer<typeof zStockAssign>;

// Multiple warehouses per legal entity (#7040, Refs #2525, #2499; Build 14b).
// A 1-warehouse SME sees a single virtual/auto-seeded default warehouse (KHO-CHINH / Kho chính) with zero setup.
export const DEFAULT_STOCK_WAREHOUSE_CODE = 'KHO-CHINH';
export const DEFAULT_STOCK_WAREHOUSE_NAME = 'Kho chính';
export const zStockWarehouseCode = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/);

export const zStockWarehouse = z.object({
  id: zId.nullable(),
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  address: z.string().nullable(),
  isDefault: z.boolean(),
  active: z.boolean(),
  persisted: z.boolean(),
});
export type StockWarehouse = z.infer<typeof zStockWarehouse>;

export const zStockWarehouseListInput = z.strictObject({
  legalEntityId: zId.optional(),
  includeInactive: z.boolean().optional(),
});
export type StockWarehouseListInput = z.infer<typeof zStockWarehouseListInput>;

export const zStockWarehouseListResult = z.object({
  legalEntityId: zId,
  defaultWarehouseId: zId.nullable(),
  warehouses: z.array(zStockWarehouse),
});
export type StockWarehouseListResult = z.infer<typeof zStockWarehouseListResult>;

export const zStockWarehouseSave = z.strictObject({
  warehouseId: zId.nullable().optional(),
  legalEntityId: zId.optional(),
  code: zStockWarehouseCode,
  name: z.string().trim().min(1).max(200),
  address: z.string().trim().max(400).nullable().optional(),
});
export type StockWarehouseSave = z.infer<typeof zStockWarehouseSave>;

export const zStockWarehouseSetActive = z.strictObject({
  warehouseId: zId,
  active: z.boolean(),
});
export type StockWarehouseSetActive = z.infer<typeof zStockWarehouseSetActive>;

export const zStockWarehouseSetDefault = z.strictObject({
  warehouseId: zId,
});
export type StockWarehouseSetDefault = z.infer<typeof zStockWarehouseSetDefault>;

export const STOCK_COSTING_METHODS = ['monthly_weighted_average', 'moving_average', 'fifo'] as const;
export type StockCostingMethod = (typeof STOCK_COSTING_METHODS)[number];
export const zStockCostingMethod = z.enum(STOCK_COSTING_METHODS);
export const zStockFiscalYear = z.number().int().min(2000).max(2100);

export const zStockCostingGet = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zStockFiscalYear.optional(),
});
export type StockCostingGet = z.infer<typeof zStockCostingGet>;

export const zStockCostingSet = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zStockFiscalYear,
  method: zStockCostingMethod,
});
export type StockCostingSet = z.infer<typeof zStockCostingSet>;

export const zStockCostingView = z.object({
  legalEntityId: zId,
  fiscalYear: zStockFiscalYear,
  method: zStockCostingMethod,
  locked: z.boolean(),
  closedMonthsCount: z.number().int().min(0),
  firstClosedMonth: z.string().nullable(),
  isHousehold: z.boolean(),
});
export type StockCostingView = z.infer<typeof zStockCostingView>;

export const zStockCostingExplainInput = z.strictObject({
  legalEntityId: zId.optional(),
  fiscalYear: zStockFiscalYear.optional(),
  method: zStockCostingMethod.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StockCostingExplainInput = z.infer<typeof zStockCostingExplainInput>;

export const STOCK_COSTING_EXPLAIN_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export const zStockCostingExplainResult = z.object({
  legalEntityId: zId,
  fiscalYear: zStockFiscalYear,
  method: zStockCostingMethod,
  locked: z.boolean(),
  isHousehold: z.boolean(),
  ai: z.enum(STOCK_COSTING_EXPLAIN_STATES),
  explanation: z.string(),
});
export type StockCostingExplainResult = z.infer<typeof zStockCostingExplainResult>;

// The month of a report: YYYY-MM, 2000 to 2099, so the month after is always a date the database takes.
export const zStockMonth = z.string().regex(/^20[0-9]{2}-(?:0[1-9]|1[0-2])$/);

export const zStockReportInput = z.strictObject({ month: zStockMonth, legalEntityId: zId.optional(), warehouseId: zId.optional() });

// One item's month, the weighted average way (#2513): quantity and value at the opening, in, out and at the closing, and the unit cost the month's goods leave at. Every figure is
// a decimal string. Provisional until a person closes the month.
export const zStockReportRow = z.object({
  itemId: zId,
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  openingQuantity: z.string(),
  openingValue: z.string(),
  inQuantity: z.string(),
  inValue: z.string(),
  outQuantity: z.string(),
  outValue: z.string(),
  closingQuantity: z.string(),
  closingValue: z.string(),
  unitCost: z.string().nullable(),
  // True when the month is closed for the item's entity: the figures are what the close stored, not a provisional average.
  closed: z.boolean(),
  costingMethod: zStockCostingMethod.optional(),
});
export type StockReportRow = z.infer<typeof zStockReportRow>;

export const zStockCardInput = z.strictObject({ itemId: zId, month: zStockMonth, warehouseId: zId.optional() });

// A month a person closed (#2513): the cost of goods sold that was posted for it, as a voucher of the books (null when nothing left the stock).
export const zStockPeriodsInput = z.strictObject({ legalEntityId: zId.optional() });
export const zStockPeriod = z.object({ id: zId, legalEntityId: zId, month: zStockMonth, totalCost: z.string(), voucherId: zId.nullable(), closedAt: z.string(), costingMethod: zStockCostingMethod.optional() });
export type StockPeriod = z.infer<typeof zStockPeriod>;

// An item's stock card for a month: its moves in order with the balance after each.
export const zStockCard = z.object({
  item: z.object({ id: zId, legalEntityId: zId, code: z.string(), name: z.string(), unit: z.string() }),
  month: zStockMonth,
  openingQuantity: z.string(),
  closingQuantity: z.string(),
  unitCost: z.string().nullable(),
  // False once the month is closed.
  provisional: z.boolean(),
  costingMethod: zStockCostingMethod.optional(),
  moves: z.array(
    z.object({
      id: zId,
      date: z.string(),
      source: z.enum(STOCK_MOVE_SOURCES),
      quantity: z.string(),
      // What came in with it (a purchase line's amount), when it brought value.
      value: z.string().nullable(),
      // Computed per-move unit cost (to 6 decimals) for unvalued moves priced by the entity's costing method (e.g. exact FIFO layer cost per issue).
      unitCost: z.string().nullable().optional(),
      balance: z.string(),
      documentId: zId.nullable(),
      lineNo: z.number().int().nullable(),
      isOpening: z.boolean().optional(),
    }),
  ),
});
export type StockCard = z.infer<typeof zStockCard>;

// The close of a month of stock (#2513): the cost of goods sold of the month, Dr 632 / Cr the stock accounts, as a general journal voucher that an owner or an admin approves like any
// posting (R3, four-eyes, fresh MFA). The server builds every line from the moves; a person names the month (and the legal entity).
export const STOCK_CLOSE_COMMAND = 'finance.stock.close_period';
export const zStockCloseRequest = z.strictObject({ month: zStockMonth, legalEntityId: zId.optional() });
export type StockCloseRequest = z.infer<typeof zStockCloseRequest>;
// The proposal (kind finance.journal_voucher, shown as one) with the month it closes. The figures stored per item are not in it: approving builds them again from the moves, and
// itemCount and figuresHash (SHA-256 of the canonical figures) are what make a proposal stale when an item's figures changed since it was asked for.
export const zStockCloseProposal = zJournalVoucherProposal.extend({
  closingMonth: zStockMonth,
  itemCount: z.number().int().min(1).max(100000),
  figuresHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type StockCloseProposal = z.infer<typeof zStockCloseProposal>;
// A month with no cost to post closes at once, with no entry: the number of items whose figures it stored.
export const zStockCloseEmptyResult = z.object({ periodId: zId, items: z.number().int().min(0) });
export type StockCloseEmptyResult = z.infer<typeof zStockCloseEmptyResult>;

// What a person should know before closing a month of stock (#3712 slice 3): the books regime of the entity on the month's last day, the balance of account 1381 (goods waiting to be resolved,
// a count's shortage beyond the norm) at that day in whole dong, and whether Circular 99's rule applies: a 1381 balance with no evidence of its cause is expensed at the reporting date.
// A warning for the screen, never a block: the close goes on whatever it says.
export const zStockCloseCheck = z.object({
  month: zStockMonth,
  legalEntityId: zId,
  regime: z.string(),
  balance1381: z.string(),
  applies: z.boolean(),
});
export type StockCloseCheck = z.infer<typeof zStockCloseCheck>;

// The finance coworker on stock (#2514). Read-only: a suggestion is never a match (a person assigns the line, which teaches the name), and the low-stock list and the reorder text
// move nothing and send nothing.
// How many days a supplier takes to deliver when the org has not said (a week count of the average sales is read against it), and the bounds a person may set.
export const STOCK_LEAD_DAYS_DEFAULT = 14;
export const STOCK_LEAD_DAYS_MAX = 90;
export const zStockLeadDays = z.number().int().min(1).max(STOCK_LEAD_DAYS_MAX);
export const STOCK_EXPIRY_WARN_DAYS_DEFAULT = 30;
export const STOCK_EXPIRY_WARN_DAYS_MAX = 365;
export const zStockExpiryWarnDays = z.number().int().min(1).max(STOCK_EXPIRY_WARN_DAYS_MAX);
export const zStockSetting = z.strictObject({ leadDays: zStockLeadDays, expiryWarnDays: zStockExpiryWarnDays });
export type StockSetting = z.infer<typeof zStockSetting>;
export const zStockSettingSet = z
  .strictObject({
    leadDays: zStockLeadDays.optional(),
    expiryWarnDays: zStockExpiryWarnDays.optional(),
  })
  .refine((v) => v.leadDays !== undefined || v.expiryWarnDays !== undefined, 'at least one setting required');
export type StockSettingSet = z.infer<typeof zStockSettingSet>;
// Lines asked about in one call and items a reorder message names; the agent reads the same bounds (packages/agent stock.ts).
export const STOCK_SUGGEST_LINES_MAX = 10;
export const STOCK_REORDER_ITEMS_MAX = 20;
export const STOCK_REORDER_HINT_MAX = 200;

// ai: used (the model answered), off (the deployment has no model), busy (too many asks at once), budget (the org's AI budget of the month is spent), failed (the call failed or its
// answer was refused), quiet (nothing to ask about). Without an answer the screen works as it does with AI off.
export const zStockAiState = z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']);
export type StockAiState = z.infer<typeof zStockAiState>;

// The goods lines of one legal entity the person is looking at (at most STOCK_SUGGEST_LINES_MAX); the server reads their descriptions from the books, never from the request.
export const zStockSuggestInput = z.strictObject({
  legalEntityId: zId,
  lines: z.array(z.strictObject({ documentId: zId, lineNo: z.number().int().positive() })).min(1).max(STOCK_SUGGEST_LINES_MAX),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StockSuggestInput = z.infer<typeof zStockSuggestInput>;
// A suggestion: the item the coworker thinks the line is about and the one-line reason it gave. The reason is the model's text, shown as such and never stored.
export const zStockSuggestion = z.object({ documentId: zId, lineNo: z.number().int(), itemId: zId, reason: z.string() });
export const zStockSuggested = z.object({ ai: zStockAiState, suggestions: z.array(zStockSuggestion) });
export type StockSuggested = z.infer<typeof zStockSuggested>;

// Items running low: the average sales out of the last eight weeks (or of the days since the item's first move, at least seven) against what is on hand. An item is low when its cover
// (days of sales on hand) is shorter than the lead days. suggestedQuantity covers two lead times of sales, to whole units, less what is on hand.
// The most items one read returns (the shortest cover first); the screen asks for all of them and says when the list is cut.
export const STOCK_LOW_MAX = 200;
export const zStockLowInput = z.strictObject({
  legalEntityId: zId.optional(),
  leadDays: zStockLeadDays.optional(),
  limit: z.number().int().min(1).max(STOCK_LOW_MAX).optional(),
});
export const zStockLowWarehouseBalance = z.object({
  warehouseId: zId.nullable(),
  code: z.string(),
  name: z.string(),
  onHand: z.string(),
});
export type StockLowWarehouseBalance = z.infer<typeof zStockLowWarehouseBalance>;

export const zStockLowItem = z.object({
  itemId: zId,
  legalEntityId: zId,
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  onHand: z.string(),
  // Average units out per day, a decimal string.
  dailyOut: z.string(),
  // Whole days the stock on hand lasts at that pace; 0 when nothing is on hand.
  coverDays: z.number().int().min(0),
  suggestedQuantity: z.string(),
  // Whom the item was last bought from (the kept party of a duplicate group), when it was bought through a posted purchase.
  supplier: z.object({ partyId: zId, name: z.string(), email: z.string().nullable() }).nullable(),
  // Per-warehouse balances when the entity has more than one active warehouse (#7040).
  byWarehouse: z.array(zStockLowWarehouseBalance).optional(),
});
export type StockLowItem = z.infer<typeof zStockLowItem>;

// A reorder message for one supplier (#2514): the items and the quantities a person chose, from the same legal entity. The server reads the names and the units from the books. A message
// is a draft to read, edit and send from the person's own mail; nothing is sent from here.
export const zStockReorderAsk = z.strictObject({
  legalEntityId: zId,
  supplierPartyId: zId.optional(),
  items: z
    .array(z.strictObject({ itemId: zId, quantity: z.string().regex(/^[0-9]{1,14}(\.[0-9]{1,6})?$/) }))
    .min(1)
    .max(STOCK_REORDER_ITEMS_MAX),
  hint: z.string().trim().max(STOCK_REORDER_HINT_MAX).optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StockReorderAsk = z.infer<typeof zStockReorderAsk>;
// text: the coworker's message when ai is used, else the fixed template with the same lines; always a text the person can edit. The supplier is null when none was named.
export const zStockReorderDraft = z.object({
  ai: zStockAiState,
  supplier: z.object({ partyId: zId, name: z.string(), email: z.string().nullable() }).nullable(),
  text: z.string(),
});
export type StockReorderDraft = z.infer<typeof zStockReorderDraft>;

// The count of stock (kiểm kê, #2513 part b): a person names the day the stock was counted and what was counted of each item; the server works out the difference from the books and, when
// confirmed, posts it as adjustment moves and one entry that an owner or an admin approves like any posting (R3, four-eyes, fresh MFA).
export const STOCK_COUNT_STATUSES = ['draft', 'confirmed', 'cancelled'] as const;
// What was counted: a decimal with at most six decimals, zero allowed (nothing of the item is left).
export const zStockCountQuantity = z.string().regex(/^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$/);
// A unit cost typed for an item the books have no cost for: a decimal with at most four decimals, above zero.
export const zStockUnitCost = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/)
  .refine((v) => !/^0(?:\.0+)?$/.test(v), 'not zero');
export const zStockCountLineInput = z.strictObject({ itemId: zId, countedQuantity: zStockCountQuantity, unitCost: zStockUnitCost.nullable().optional(), lotId: zId.nullable().optional() });
// The norm for a shortage is a percentage of the book quantity, 0 to 100 with two decimals at most.
export const zStockCountCreate = z.strictObject({
  legalEntityId: zId.optional(),
  warehouseId: zId.nullable().optional(),
  countDate: zLocalDate,
  note: z.string().trim().max(300).optional(),
  lossNormPercent: z.string().regex(/^(?:100(?:\.0{1,2})?|[0-9]{1,2}(?:\.[0-9]{1,2})?)$/),
  lines: z.array(zStockCountLineInput).min(1).max(2000),
});
export type StockCountCreate = z.infer<typeof zStockCountCreate>;
export const zStockCountIdInput = z.strictObject({ countId: zId });
export const zStockCountListInput = z.strictObject({ legalEntityId: zId.optional(), limit: z.number().int().min(1).max(100).optional() });
// The items of an entity with what the books hold of each on the day, to count against.
export const zStockCountPreviewInput = z.strictObject({ countDate: zLocalDate, legalEntityId: zId.optional(), warehouseId: zId.optional() });
export const zStockCountPreviewRow = z.object({ itemId: zId, code: z.string(), name: z.string(), unit: z.string(), bookQuantity: z.string(), averageCost: z.string().nullable() });
export type StockCountPreviewRow = z.infer<typeof zStockCountPreviewRow>;
export const zStockCountLine = z.object({
  itemId: zId,
  lotId: zId.nullable().optional(),
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  countedQuantity: z.string(),
  // What the books held on the day of the count, and counted minus that (negative for a shortage).
  bookQuantity: z.string(),
  difference: z.string(),
  // The unit cost the difference is priced at, and what it is worth in whole dong, signed like the difference.
  unitCost: z.string().nullable(),
  value: z.string(),
  // For a shortage: the part of its value within the norm.
  withinNorm: z.string(),
});
export const zStockCount = z.object({
  id: zId,
  legalEntityId: zId,
  warehouseId: zId.nullable().optional(),
  countDate: zLocalDate,
  status: z.enum(STOCK_COUNT_STATUSES),
  note: z.string().nullable(),
  lossNormPercent: z.string(),
  createdAt: z.string(),
  confirmedAt: z.string().nullable(),
  voucherId: zId.nullable(),
  // What a confirmed count's surplus is worth, whole dong ('0' for a count with none and for one not confirmed), the voucher that resolved it (#3712 slice 2a) and the proposal of one that waits.
  surplus: z.string(),
  surplusVoucherId: zId.nullable(),
  surplusProposalId: zId.nullable(),
  // A draft is worked out from the books as they read now; a confirmed count shows what its adjustments made.
  lines: z.array(zStockCountLine),
});
export type StockCount = z.infer<typeof zStockCount>;

// What a person needs to decide where the surplus of a confirmed count goes (#3712 slice 2b). All of it is the code's, read from the books: the items in surplus (the largest by value first, at most
// STOCK_SURPLUS_NOTE_ITEMS and how many more), the total in whole dong, the supplier the goods were last received from when there is one (a hint, never chosen for the person), whether a person made
// a manual entry on 3381 since the count (the surplus may already be settled by hand), and where the resolution stands. `explanation` is the accounting coworker's plain words about it, or null; `ai`
// says why there is none ('off': no model on this deployment; 'busy': the member asks too often; 'budget': the AI budget is spent; 'failed': the call failed; 'refused': the answer named something
// the facts do not). The core works the same with AI off, and the person chooses the account.
export const STOCK_SURPLUS_NOTE_ITEMS = 8;
export const STOCK_SURPLUS_NOTE_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export const zStockSurplusNoteInput = z.strictObject({ countId: zId, lang: z.enum(['vi', 'en']).optional() });
export const zStockSurplusSource = z.object({
  countId: zId,
  countDate: zLocalDate,
  total: z.string(),
  items: z.array(z.object({ name: z.string(), quantity: z.string(), unit: z.string(), value: z.string() })).max(STOCK_SURPLUS_NOTE_ITEMS),
  moreItems: z.number().int().min(0),
  supplier: z.object({ partyId: zId, name: z.string(), lastReceived: zLocalDate }).nullable(),
  manualEntry: z.boolean(),
  voucherId: zId.nullable(),
  proposalId: zId.nullable(),
});
export type StockSurplusSource = z.infer<typeof zStockSurplusSource>;
export const zStockSurplusNote = zStockSurplusSource.extend({
  ai: z.enum(STOCK_SURPLUS_NOTE_STATES),
  explanation: z.string().nullable(),
});
export type StockSurplusNote = z.infer<typeof zStockSurplusNote>;
export const STOCK_COUNT_COMMAND = 'finance.stock.count_confirm';
// The proposal (kind finance.journal_voucher, shown as one) with the count it posts. The lines of the count are not in it: approving builds them again from the books, and lineCount and
// figuresHash (SHA-256 of the canonical figures) are what make a proposal stale when a figure changed since it was asked for.
export const zStockCountProposal = zJournalVoucherProposal.extend({
  countId: zId,
  lineCount: z.number().int().min(1).max(2000),
  figuresHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type StockCountProposal = z.infer<typeof zStockCountProposal>;

// Opening stock on hand when the books begin (#6762): entered once per legal entity before any other stock move exists for those items.
// Writes manual opening stock moves with their opening value and NO ledger entry (the opening balance entry already holds account 15x).
export const STOCK_OPENING_MAX_LINES = 2000;
export const zStockOpeningQuantity = zStockQuantity.refine((v) => !v.startsWith('-'), 'above zero');
export const zStockOpeningLineInput = z.strictObject({
  itemId: zId,
  quantity: zStockOpeningQuantity,
  unitCost: zStockUnitCost,
  lotId: zId.nullable().optional(),
});
export type StockOpeningLineInput = z.infer<typeof zStockOpeningLineInput>;

export const zStockOpeningRecordInput = z.strictObject({
  legalEntityId: zId.optional(),
  warehouseId: zId.nullable().optional(),
  openingDate: zLocalDate,
  lines: z.array(zStockOpeningLineInput).min(1).max(STOCK_OPENING_MAX_LINES),
});
export type StockOpeningRecordInput = z.infer<typeof zStockOpeningRecordInput>;

export const zStockOpeningRecordResult = z.object({
  legalEntityId: zId,
  openingDate: zLocalDate,
  items: z.number().int().min(1),
  totalValue: z.string(),
});
export type StockOpeningRecordResult = z.infer<typeof zStockOpeningRecordResult>;

export const zStockOpeningCheckInput = z.strictObject({
  legalEntityId: zId.optional(),
  warehouseId: zId.optional(),
});
export type StockOpeningCheckInput = z.infer<typeof zStockOpeningCheckInput>;

export const zStockOpeningAccountCheck = z.object({
  accountCode: z.string(),
  stockValue: z.string(),
  openingBalance: z.string(),
  difference: z.string(),
});
export type StockOpeningAccountCheck = z.infer<typeof zStockOpeningAccountCheck>;

export const zStockOpeningCheck = z.object({
  legalEntityId: zId,
  recorded: z.boolean(),
  openingDate: zLocalDate.nullable(),
  itemCount: z.number().int().min(0),
  totalStockValue: z.string(),
  openingBalanceDate: zLocalDate.nullable(),
  hasOpeningBalance: z.boolean(),
  accounts: z.array(zStockOpeningAccountCheck),
});
export type StockOpeningCheck = z.infer<typeof zStockOpeningCheck>;

// Inter-warehouse stock transfers (#7041, Refs #2525, #2499; Build 14c):
// draft -> confirmed | cancelled; confirmed transfers write paired out/in stock_move rows in one transaction with zero GL entry.
export const STOCK_TRANSFER_STATUSES = ['draft', 'confirmed', 'cancelled'] as const;
export type StockTransferStatusKey = (typeof STOCK_TRANSFER_STATUSES)[number];
export const STOCK_TRANSFER_SIDES = ['out', 'in'] as const;
export type StockTransferSideKey = (typeof STOCK_TRANSFER_SIDES)[number];
export const STOCK_TRANSFER_MAX_LINES = 500;
export const STOCK_TRANSFER_REVERSE_REASON_MAX = 300;
export const STOCK_TRANSFER_SUGGEST_MAX = 10;

export const zStockTransferQuantity = zStockQuantity.refine((v) => !v.startsWith('-'), 'above zero');

export const zStockTransferLineInput = z.strictObject({
  itemId: zId,
  quantity: zStockTransferQuantity,
  lotId: zId.nullable().optional(),
});
export type StockTransferLineInput = z.infer<typeof zStockTransferLineInput>;

export const zStockTransferCreateInput = z.strictObject({
  legalEntityId: zId.optional(),
  transferNo: z.string().trim().min(1).max(60).optional(),
  transferDate: zLocalDate,
  fromWarehouseId: zId,
  toWarehouseId: zId,
  note: z.string().trim().max(300).optional(),
  lines: z.array(zStockTransferLineInput).min(1).max(STOCK_TRANSFER_MAX_LINES),
});
export type StockTransferCreateInput = z.infer<typeof zStockTransferCreateInput>;

export const zStockTransferIdInput = z.strictObject({
  transferId: zId,
});
export type StockTransferIdInput = z.infer<typeof zStockTransferIdInput>;

export const zStockTransferReverseInput = z.strictObject({
  transferId: zId,
  reason: z.string().trim().min(1).max(STOCK_TRANSFER_REVERSE_REASON_MAX),
});
export type StockTransferReverseInput = z.infer<typeof zStockTransferReverseInput>;

export const zStockTransferListInput = z.strictObject({
  legalEntityId: zId.optional(),
  status: z.enum(STOCK_TRANSFER_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type StockTransferListInput = z.infer<typeof zStockTransferListInput>;

export const zStockTransferLine = z.object({
  id: zId,
  lineNo: z.number().int().min(1),
  itemId: zId,
  lotId: zId.nullable().optional(),
  lotCode: z.string().nullable().optional(),
  expiryDate: zLocalDate.nullable().optional(),
  code: z.string(),
  name: z.string(),
  unit: z.string(),
  quantity: z.string(),
});
export type StockTransferLine = z.infer<typeof zStockTransferLine>;

export const zStockTransfer = z.object({
  id: zId,
  legalEntityId: zId,
  legalEntityName: z.string(),
  legalEntityTaxCode: z.string().nullable(),
  transferNo: z.string(),
  transferDate: zLocalDate,
  fromWarehouseId: zId,
  fromWarehouseCode: z.string(),
  fromWarehouseName: z.string(),
  fromWarehouseAddress: z.string().nullable(),
  toWarehouseId: zId,
  toWarehouseCode: z.string(),
  toWarehouseName: z.string(),
  toWarehouseAddress: z.string().nullable(),
  status: z.enum(STOCK_TRANSFER_STATUSES),
  note: z.string().nullable(),
  reversed: z.boolean(),
  createdAt: z.string(),
  confirmedAt: z.string().nullable(),
  lines: z.array(zStockTransferLine),
});
export type StockTransfer = z.infer<typeof zStockTransfer>;

export const zStockTransferSuggestInput = z.strictObject({
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(STOCK_TRANSFER_SUGGEST_MAX).optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StockTransferSuggestInput = z.infer<typeof zStockTransferSuggestInput>;

export const zStockTransferSuggestionPair = z.object({
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  unit: z.string(),
  fromWarehouseId: zId,
  fromWarehouseCode: z.string(),
  fromWarehouseName: z.string(),
  fromOnHand: z.string(),
  toWarehouseId: zId,
  toWarehouseCode: z.string(),
  toWarehouseName: z.string(),
  toOnHand: z.string(),
  suggestedQuantity: z.string(),
});
export type StockTransferSuggestionPair = z.infer<typeof zStockTransferSuggestionPair>;

export const zStockTransferSuggestSource = z.object({
  legalEntityId: zId,
  activeWarehouseCount: z.number().int().min(0),
  suggestions: z.array(zStockTransferSuggestionPair),
});
export type StockTransferSuggestSource = z.infer<typeof zStockTransferSuggestSource>;

export const zStockTransferSuggestResult = zStockTransferSuggestSource.extend({
  ai: z.enum(STOCK_SURPLUS_NOTE_STATES),
  explanation: z.string(),
});
export type StockTransferSuggestResult = z.infer<typeof zStockTransferSuggestResult>;

// Optional lot and expiry tracking, FEFO, and expiry warnings (#7042, Refs #2525, #2499; Build 14d).
export const STOCK_LOT_CODE_MAX = 80;
export const STOCK_LOT_NOTE_MAX = 500;
export const STOCK_EXPIRING_MAX = 200;

export const zStockLot = z.object({
  id: zId,
  legalEntityId: zId,
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  unit: z.string(),
  lotCode: z.string(),
  manufactureDate: zLocalDate.nullable(),
  expiryDate: zLocalDate.nullable(),
  note: z.string().nullable(),
  active: z.boolean(),
  onHand: z.string(),
  createdAt: z.string(),
});
export type StockLot = z.infer<typeof zStockLot>;

export const zStockLotListInput = z.strictObject({
  legalEntityId: zId.optional(),
  itemId: zId.optional(),
  warehouseId: zId.optional(),
  includeInactive: z.boolean().optional(),
  onlyPositive: z.boolean().optional(),
});
export type StockLotListInput = z.infer<typeof zStockLotListInput>;

export const zStockLotSaveInput = z.strictObject({
  lotId: zId.nullable().optional(),
  itemId: zId,
  lotCode: z.string().trim().min(1).max(STOCK_LOT_CODE_MAX),
  manufactureDate: zLocalDate.nullable().optional(),
  expiryDate: zLocalDate.nullable().optional(),
  note: z.string().trim().max(STOCK_LOT_NOTE_MAX).nullable().optional(),
  active: z.boolean().optional(),
});
export type StockLotSaveInput = z.infer<typeof zStockLotSaveInput>;

export const zStockLotFefoPlanInput = z.strictObject({
  itemId: zId,
  quantity: zStockQuantity.refine((v) => !v.startsWith('-'), 'above zero'),
  warehouseId: zId.nullable().optional(),
  asOfDate: zLocalDate.optional(),
  includeExpired: z.boolean().optional(),
});
export type StockLotFefoPlanInput = z.infer<typeof zStockLotFefoPlanInput>;

export const zStockLotFefoAllocation = z.object({
  lotId: zId,
  lotCode: z.string(),
  expiryDate: zLocalDate.nullable(),
  available: z.string(),
  allocated: z.string(),
  expired: z.boolean(),
});
export type StockLotFefoAllocation = z.infer<typeof zStockLotFefoAllocation>;

export const zStockLotFefoExpired = z.object({
  lotId: zId,
  lotCode: z.string(),
  expiryDate: zLocalDate,
  available: z.string(),
});
export type StockLotFefoExpired = z.infer<typeof zStockLotFefoExpired>;

export const zStockLotFefoPlan = z.object({
  itemId: zId,
  warehouseId: zId.nullable(),
  asOfDate: zLocalDate,
  requested: z.string(),
  allocations: z.array(zStockLotFefoAllocation),
  shortfall: z.string(),
  expiredLots: z.array(zStockLotFefoExpired),
});
export type StockLotFefoPlan = z.infer<typeof zStockLotFefoPlan>;

export const zStockLotExpiringInput = z.strictObject({
  legalEntityId: zId.optional(),
  warehouseId: zId.optional(),
  warnDays: zStockExpiryWarnDays.optional(),
  asOfDate: zLocalDate.optional(),
  limit: z.number().int().min(1).max(STOCK_EXPIRING_MAX).optional(),
});
export type StockLotExpiringInput = z.infer<typeof zStockLotExpiringInput>;

export const zStockLotExpiringRow = z.object({
  lotId: zId,
  legalEntityId: zId,
  itemId: zId,
  itemCode: z.string(),
  itemName: z.string(),
  unit: z.string(),
  lotCode: z.string(),
  expiryDate: zLocalDate,
  daysLeft: z.number().int(),
  status: z.enum(['expired', 'expiring']),
  onHand: z.string(),
});
export type StockLotExpiringRow = z.infer<typeof zStockLotExpiringRow>;

export const zStockLotExpiringResult = z.object({
  legalEntityId: zId,
  asOfDate: zLocalDate,
  warnDays: zStockExpiryWarnDays,
  expiredCount: z.number().int().min(0),
  expiringCount: z.number().int().min(0),
  lots: z.array(zStockLotExpiringRow),
});
export type StockLotExpiringResult = z.infer<typeof zStockLotExpiringResult>;

export const zStockExpiryAlertInput = z.strictObject({
  legalEntityId: zId.optional(),
  warehouseId: zId.optional(),
  warnDays: zStockExpiryWarnDays.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StockExpiryAlertInput = z.infer<typeof zStockExpiryAlertInput>;

export const zStockExpiryAlertResult = zStockLotExpiringResult.extend({
  ai: z.enum(STOCK_SURPLUS_NOTE_STATES),
  summary: z.string(),
});
export type StockExpiryAlertResult = z.infer<typeof zStockExpiryAlertResult>;
