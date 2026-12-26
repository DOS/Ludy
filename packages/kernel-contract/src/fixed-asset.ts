// The register of fixed assets and prepaid costs (#919): what a user enters and what the register shows. The finance
// module decides every rule (modules/finance/src/fixed-assets.ts); the shapes here are shared with the SPA.
import { z } from 'zod';
import { zAccountCode, zId, zJournalAmount, zMoney } from './schemas.ts';
import { zMonth } from './journal-voucher.ts';

export const FIXED_ASSET_KINDS = ['fixed_asset', 'prepaid_cost'] as const;
export const zFixedAssetKind = z.enum(FIXED_ASSET_KINDS);

export const zFixedAssetCreate = z.object({
  kind: zFixedAssetKind,
  name: z.string().trim().min(1).max(500),
  // Whole dong, like the monthly amounts it is split into.
  cost: zJournalAmount,
  // 211x or 213x for a fixed asset, 242 for a prepaid cost or tool.
  assetAccount: zAccountCode,
  // 214x for a fixed asset; absent for a prepaid cost.
  accumulatedAccount: zAccountCode.nullable().optional(),
  // Where the monthly amount goes: 154, 6xx or 8xx.
  expenseAccount: zAccountCode,
  startMonth: zMonth,
  months: z.number().int().min(1).max(600),
  // An asset carried in with the opening balances (#6763): its true cost and start month stay, and this says what the opening entry carries for it, the accumulated depreciation (214) and the months of use that
  // covers from the start month. The schedule then continues from the month after them. Fixed assets only, and only once the opening balances are posted: the months must run exactly to the books' start.
  broughtForward: z.object({ amount: zJournalAmount, months: z.number().int().min(1).max(600) }).nullable().optional(),
  // The approved purchase line it comes from, when it does.
  source: z.object({ documentId: zId, lineNo: z.number().int().positive() }).nullable().optional(),
  // The register of one legal entity (#1280), as in zLegalEntityChoice; an entry from a purchase line is in the
  // document's entity.
  legalEntityId: zId.optional(),
});
export type FixedAssetCreate = z.infer<typeof zFixedAssetCreate>;

// Why a fixed asset leaves the books (#6711): disposed of (thanh ly) or written off (xoa so) makes Ly propose the disposal voucher; any other end (a schedule stopped for another reason) proposes nothing.
export const FIXED_ASSET_DISPOSALS = ['disposed', 'written_off'] as const;
export const zFixedAssetDisposal = z.enum(FIXED_ASSET_DISPOSALS);
export type FixedAssetDisposal = z.infer<typeof zFixedAssetDisposal>;

// Whether an ended fixed asset can still get its disposal voucher proposed (#6902, follow-up of #6715):
// - none: active asset, or prepaid cost (no disposal voucher).
// - can_propose: ended fixed asset with a link row in fixed_asset_end_proposal and no live proposal (null proposal, or rejected, failed or expired).
// - waiting: latest disposal proposal is pending or approved.
// - done: latest disposal proposal was executed.
// - not_tracked: ended fixed asset with no link row (ended before fixed_asset_end_proposal existed).
export const FIXED_ASSET_DISPOSAL_STATES = ['none', 'waiting', 'done', 'can_propose', 'not_tracked'] as const;
export const zFixedAssetDisposalState = z.enum(FIXED_ASSET_DISPOSAL_STATES);
export type FixedAssetDisposalState = z.infer<typeof zFixedAssetDisposalState>;

export const zFixedAssetEnd = z.object({
  assetId: zId,
  // The last month that still counts.
  month: zMonth,
  reason: z.string().trim().min(1).max(500),
  // Set when the asset is disposed of or written off: Ly then proposes the disposal journal voucher for a person to approve (fixed assets only).
  disposal: zFixedAssetDisposal.optional(),
});
// What the end gives back: the asset, and the disposal voucher proposal when one was asked for.
export const zFixedAssetEndResult = z.object({ assetId: zId, proposalId: zId.nullable() });
export type FixedAssetEndResult = z.infer<typeof zFixedAssetEndResult>;

export const zFixedAsset = z.object({
  id: zId,
  kind: zFixedAssetKind,
  name: z.string(),
  cost: zMoney,
  assetAccount: z.string(),
  accumulatedAccount: z.string().nullable(),
  expenseAccount: z.string(),
  startMonth: zMonth,
  months: z.number().int(),
  // What the opening entry carries for the asset (#6763), or null for one bought after the books began; absent from a server that does not know it.
  broughtForward: z.object({ amount: zMoney, months: z.number().int() }).nullable().optional(),
  // The planned last month of the schedule.
  lastMonth: zMonth,
  ended: z.object({ month: zMonth, reason: z.string() }).nullable(),
  source: z.object({ documentId: zId, lineNo: z.number().int() }).nullable(),
  // What was posted so far (in Ludy, not the brought-forward amount), the months posted, and what is left in the books (the cost less the brought-forward amount and what was posted).
  posted: zMoney,
  postedMonths: z.number().int(),
  remaining: zMoney,
  // The latest month posted, or null.
  lastPostedMonth: zMonth.nullable(),
  // Server-computed disposal proposal state for ended fixed assets (#6902).
  disposal: zFixedAssetDisposalState,
});
export type FixedAsset = z.infer<typeof zFixedAsset>;

// A purchase line booked to an asset account (211, 213 or 242) that no register entry names (#6641): the person is asked to enter it. The read is of one legal entity and gives at most
// UNREGISTERED_ASSET_LINES_MAX lines, oldest invoice first; `total` counts them all. kind is the register's kind its account says: 242 is a prepaid cost, 211 and 213 a fixed asset.
export const UNREGISTERED_ASSET_LINES_MAX = 50;
export const zUnregisteredAsset = z.object({
  documentId: zId,
  lineNo: z.number().int().positive(),
  description: z.string(),
  // The invoice's date, YYYY-MM-DD.
  invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  account: z.string(),
  amount: zMoney,
  kind: zFixedAssetKind,
  // The line is of an adjustment invoice (#6654): it changes the cost of an asset that is already there (Circular 45/2013/TT-BTC), so the screen lists it with a note and offers no new entry. It still counts at year end.
  adjustment: z.boolean(),
});
export type UnregisteredAsset = z.infer<typeof zUnregisteredAsset>;
// covered (#6654): how many lines of a replacement are left off the list because the document they replace is named by a register entry (the replacement's cost is already in the register through that entry).
export const zUnregisteredAssets = z.object({ lines: z.array(zUnregisteredAsset).max(UNREGISTERED_ASSET_LINES_MAX), total: z.number().int().nonnegative(), covered: z.number().int().nonnegative() });
export type UnregisteredAssets = z.infer<typeof zUnregisteredAssets>;

// The brought-forward depreciation of the register against account 214 of the opening entry (#6792): a reconciliation for the accountant, never a refusal. Per 214 account the register's total and the opening
// entry's net credit, the accounts where they differ (code fixed_asset.bf_214_mismatch), and the assets whose first month to post is not the month after the opening entry in force, because they were registered
// against another opening date or an entry that is gone (code fixed_asset.bf_opening_moved). null from the query when the register has no brought-forward asset. Amounts are decimal strings.
export const BF_214_MISMATCH = 'fixed_asset.bf_214_mismatch';
export const BF_OPENING_MOVED = 'fixed_asset.bf_opening_moved';
export const zFixedAssetOpeningCheck = z.object({
  // The opening entry in force: its date, or null when there is none (it was reversed and not posted again).
  openingDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  accounts: z.array(z.object({ account: z.string(), registered: zMoney, opening: zMoney, difference: zMoney })).max(200),
  differences: z.array(z.object({ code: z.literal(BF_214_MISMATCH), account: z.string(), registered: zMoney, opening: zMoney, difference: zMoney })).max(200),
  moved: z.array(z.object({ code: z.literal(BF_OPENING_MOVED), assetId: zId, name: z.string(), scheduledFrom: z.string().regex(/^\d{4}-\d{2}$/), openingFrom: z.string().regex(/^\d{4}-\d{2}$/).nullable() })).max(5000),
  // What the month close counts: the accounts that differ plus the assets registered against another opening date.
  open: z.number().int().nonnegative(),
});
export type FixedAssetOpeningCheck = z.infer<typeof zFixedAssetOpeningCheck>;

// Monthly prepaid expense (242 / 1300) and fixed asset depreciation (214 / 1510 / 1610) pre-flight advisor (#13048).
// Strictly read-only and proposal-only: computes exact decimal.js NBV roll-forwards and deterministic anomaly flags
// (100% functional with AI off); human approval via Inbox is still required before any journal entry posts.
export const DEPRECIATION_PREFLIGHT_ANOMALY_CODES = [
  'missing_useful_life',
  'already_fully_amortized',
  'unposted_prior_month_gap',
  'mid_month_disposal_proration',
] as const;
export const zDepreciationPreflightAnomalyCode = z.enum(DEPRECIATION_PREFLIGHT_ANOMALY_CODES);
export type DepreciationPreflightAnomalyCode = z.infer<typeof zDepreciationPreflightAnomalyCode>;

export const DEPRECIATION_PREFLIGHT_ANOMALY_SEVERITIES = ['blocking', 'warning', 'info'] as const;
export const zDepreciationPreflightAnomalySeverity = z.enum(DEPRECIATION_PREFLIGHT_ANOMALY_SEVERITIES);
export type DepreciationPreflightAnomalySeverity = z.infer<typeof zDepreciationPreflightAnomalySeverity>;

export const DEPRECIATION_PREFLIGHT_ITEM_STATUSES = [
  'due',
  'posted',
  'fully_amortized',
  'held_back',
  'not_due',
] as const;
export const zDepreciationPreflightItemStatus = z.enum(DEPRECIATION_PREFLIGHT_ITEM_STATUSES);
export type DepreciationPreflightItemStatus = z.infer<typeof zDepreciationPreflightItemStatus>;

export const zDepreciationPreflightInput = z.object({
  month: zMonth.optional(),
  legalEntityId: zId.optional(),
});
export type DepreciationPreflightInput = z.infer<typeof zDepreciationPreflightInput>;

export const zDepreciationPreflightAnomaly = z.object({
  code: zDepreciationPreflightAnomalyCode,
  severity: zDepreciationPreflightAnomalySeverity,
  assetId: zId,
  assetName: z.string(),
  kind: zFixedAssetKind,
  account: z.string(),
  missingMonths: z.array(zMonth).max(600).optional(),
});
export type DepreciationPreflightAnomaly = z.infer<typeof zDepreciationPreflightAnomaly>;

export const zDepreciationPreflightItem = z.object({
  assetId: zId,
  kind: zFixedAssetKind,
  name: z.string(),
  assetAccount: z.string(),
  accumulatedAccount: z.string().nullable(),
  expenseAccount: z.string(),
  startMonth: zMonth,
  lastMonth: zMonth,
  months: z.number().int(),
  endedMonth: zMonth.nullable(),
  cost: zMoney,
  openingAccumulated: zMoney,
  openingNbv: zMoney,
  monthlyCharge: zMoney,
  alreadyPostedThisMonth: z.boolean(),
  postedThisMonthAmount: zMoney,
  closingAccumulated: zMoney,
  closingNbv: zMoney,
  status: zDepreciationPreflightItemStatus,
  anomalyCodes: z.array(zDepreciationPreflightAnomalyCode),
});
export type DepreciationPreflightItem = z.infer<typeof zDepreciationPreflightItem>;

export const zDepreciationPreflightKindSummary = z.object({
  assetCount: z.number().int().nonnegative(),
  dueCount: z.number().int().nonnegative(),
  postedCount: z.number().int().nonnegative(),
  fullyAmortizedCount: z.number().int().nonnegative(),
  totalCost: zMoney,
  openingAccumulated: zMoney,
  openingNbv: zMoney,
  dueMonthlyCharge: zMoney,
  postedThisMonthTotal: zMoney,
  closingAccumulated: zMoney,
  closingNbv: zMoney,
});
export type DepreciationPreflightKindSummary = z.infer<typeof zDepreciationPreflightKindSummary>;

export const zDepreciationPreflightReport = z.object({
  month: zMonth,
  legalEntityId: zId,
  regime: z.string(),
  currency: z.string().min(3).max(8),
  periodLocked: z.boolean(),
  lockedThrough: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  totalCost: zMoney,
  openingAccumulated: zMoney,
  openingNbv: zMoney,
  dueMonthlyCharge: zMoney,
  postedThisMonthTotal: zMoney,
  closingAccumulated: zMoney,
  closingNbv: zMoney,
  dueCount: z.number().int().nonnegative(),
  postedCount: z.number().int().nonnegative(),
  fullyAmortizedCount: z.number().int().nonnegative(),
  heldBackCount: z.number().int().nonnegative(),
  fixedAssets: zDepreciationPreflightKindSummary,
  prepaidCosts: zDepreciationPreflightKindSummary,
  anomalies: z.array(zDepreciationPreflightAnomaly).max(20000),
  items: z.array(zDepreciationPreflightItem).max(5000),
  canPrepareProposal: z.boolean(),
  requiresHumanApproval: z.literal(true),
  deterministicOnly: z.literal(true),
});
export type DepreciationPreflightReport = z.infer<typeof zDepreciationPreflightReport>;
