// Monthly depreciation of fixed assets and allocation of prepaid costs (#919), straight line: each month of use takes
// the cost divided by the months, rounded down to whole dong, and the last month takes what is left, so the schedule
// adds up to the cost exactly. A month counts from the start month for the months of use, and not after the month an
// asset was stopped or disposed of (that month still counts). Sources (TT133, Articles 35 and 36 for 211 and 214;
// Article 33 for 242): straight-line depreciation by month from the month of use; the useful life comes from the
// accountant, within the bands of Circular 45/2013/TT-BTC. An asset carried in with the opening balances (#6763) keeps its true cost and start month and
// brings forward what was depreciated: see monthAmount. Spreading the book value left (cost less accumulated depreciation) over the months left is the usual way to carry a schedule on; the primary text
// (Circular 45/2013/TT-BTC with its amendments, and the TT99 equivalent) could not be read on 2026-12-06 (vbpl.vn and thuvienphapluat.vn refused the cloud network), so no article is cited here and the point is
// on #61 for the accountant. It is a safe default: the schedule adds up to the cost exactly, and a different split changes only the monthly amount, never the total.
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { canonical, minorUnits } from './money.ts';

export interface ScheduledAsset {
  cost: Money;
  startMonth: string;
  months: number;
  endedMonth: string | null;
  // What the opening entry carried for the asset (#6763): the accumulated depreciation, and the months of use it covers from the start month. Absent or 0 for an asset bought after the books began.
  broughtForwardAmount?: Money;
  broughtForwardMonths?: number;
}

// 'YYYY-MM-01' of a 'YYYY-MM-DD' or 'YYYY-MM' text.
export function firstOfMonth(value: string): string {
  return `${value.slice(0, 7)}-01`;
}

// Whole months from a to b (both first days of a month): 0 for the same month, negative when b is before a.
export function monthsBetween(a: string, b: string): number {
  const [ay, am] = a.split('-').map(Number) as [number, number];
  const [by, bm] = b.split('-').map(Number) as [number, number];
  return (by - ay) * 12 + (bm - am);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const index = y * 12 + (m - 1) + n;
  return `${String(Math.floor(index / 12)).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}-01`;
}

// The last month of the schedule as planned (before any early end).
export function lastMonth(asset: Pick<ScheduledAsset, 'startMonth' | 'months'>): string {
  return addMonths(asset.startMonth, asset.months - 1);
}

function regular(amount: Money, months: number, scale = 0): DecimalValue {
  return money(amount).dividedBy(months).toDecimalPlaces(scale, Decimal.ROUND_DOWN);
}

// The months of use behind the books' start, which the schedule skips (0 for an asset with nothing brought forward).
export const broughtMonths = (asset: Pick<ScheduledAsset, 'broughtForwardMonths'>): number => asset.broughtForwardMonths ?? 0;

// The first month the schedule posts in Ludy: the month after the brought-forward ones, the start month when there are none.
export const firstScheduledMonth = (asset: Pick<ScheduledAsset, 'startMonth' | 'broughtForwardMonths'>): string => addMonths(asset.startMonth, broughtMonths(asset));

// The amount of the asset for a month, or '0' outside its schedule. With a brought-forward amount (an asset carried in with the opening balances, #6763) the months already used are skipped and the cost less
// what was depreciated is spread over the months left, the last one taking the remainder: the schedule still adds up to the cost exactly (brought forward plus every month posted).
export function monthAmount(asset: ScheduledAsset, month: string, bookCurrency = 'VND'): Money {
  const index = monthsBetween(asset.startMonth, month);
  const used = broughtMonths(asset);
  if (index < used || index >= asset.months) return '0';
  if (asset.endedMonth !== null && month > asset.endedMonth) return '0';
  const left = asset.months - used;
  const toSpread = money(asset.cost).minus(money(asset.broughtForwardAmount ?? '0'));
  const scale = minorUnits(bookCurrency.trim().toUpperCase());
  const base = regular(canonical(toSpread), left, scale);
  if (index < asset.months - 1) return canonical(base);
  return canonical(toSpread.minus(base.times(left - 1)));
}

// What the asset is still worth in the books: its cost less what was posted for it.
export function remainingValue(cost: Money, posted: readonly Money[]): Money {
  return canonical(posted.reduce((acc, p) => acc.minus(money(p)), money(cost)));
}

export type DepreciationPreflightAnomalyCode =
  | 'missing_useful_life'
  | 'already_fully_amortized'
  | 'unposted_prior_month_gap'
  | 'mid_month_disposal_proration';

export type DepreciationPreflightAnomalySeverity = 'blocking' | 'warning' | 'info';

export type DepreciationPreflightItemStatus = 'due' | 'posted' | 'fully_amortized' | 'held_back' | 'not_due';

export interface DepreciationPreflightPostedLine {
  readonly month: string;
  readonly amount: Money;
}

export interface DepreciationPreflightAssetInput {
  readonly id: string;
  readonly kind: 'fixed_asset' | 'prepaid_cost';
  readonly name: string;
  readonly cost: Money;
  readonly assetAccount: string;
  readonly accumulatedAccount: string | null;
  readonly expenseAccount: string;
  readonly startMonth: string;
  readonly months: number;
  readonly endedMonth: string | null;
  readonly broughtForwardAmount?: Money | undefined;
  readonly broughtForwardMonths?: number | undefined;
  readonly livePostedMonths: readonly DepreciationPreflightPostedLine[];
  readonly targetMonthReversed?: boolean | undefined;
  readonly disposalExecuted?: boolean | undefined;
}

export interface DepreciationPreflightAnomaly {
  readonly code: DepreciationPreflightAnomalyCode;
  readonly severity: DepreciationPreflightAnomalySeverity;
  readonly assetId: string;
  readonly assetName: string;
  readonly kind: 'fixed_asset' | 'prepaid_cost';
  readonly account: string;
  readonly missingMonths?: string[] | undefined;
}

export interface DepreciationPreflightItem {
  readonly assetId: string;
  readonly kind: 'fixed_asset' | 'prepaid_cost';
  readonly name: string;
  readonly assetAccount: string;
  readonly accumulatedAccount: string | null;
  readonly expenseAccount: string;
  readonly startMonth: string;
  readonly lastMonth: string;
  readonly months: number;
  readonly endedMonth: string | null;
  readonly cost: Money;
  readonly openingAccumulated: Money;
  readonly openingNbv: Money;
  readonly monthlyCharge: Money;
  readonly alreadyPostedThisMonth: boolean;
  readonly postedThisMonthAmount: Money;
  readonly closingAccumulated: Money;
  readonly closingNbv: Money;
  readonly status: DepreciationPreflightItemStatus;
  readonly anomalyCodes: DepreciationPreflightAnomalyCode[];
}

export interface DepreciationPreflightKindSummary {
  readonly assetCount: number;
  readonly dueCount: number;
  readonly postedCount: number;
  readonly fullyAmortizedCount: number;
  readonly totalCost: Money;
  readonly openingAccumulated: Money;
  readonly openingNbv: Money;
  readonly dueMonthlyCharge: Money;
  readonly postedThisMonthTotal: Money;
  readonly closingAccumulated: Money;
  readonly closingNbv: Money;
}

export interface DepreciationPreflightSummary {
  readonly month: string;
  readonly currency: string;
  readonly totalCost: Money;
  readonly openingAccumulated: Money;
  readonly openingNbv: Money;
  readonly dueMonthlyCharge: Money;
  readonly postedThisMonthTotal: Money;
  readonly closingAccumulated: Money;
  readonly closingNbv: Money;
  readonly dueCount: number;
  readonly postedCount: number;
  readonly fullyAmortizedCount: number;
  readonly heldBackCount: number;
  readonly fixedAssets: DepreciationPreflightKindSummary;
  readonly prepaidCosts: DepreciationPreflightKindSummary;
  readonly anomalies: DepreciationPreflightAnomaly[];
  readonly items: DepreciationPreflightItem[];
  readonly canPrepareProposal: boolean;
}

function summarizeKind(items: readonly DepreciationPreflightItem[]): DepreciationPreflightKindSummary {
  let dueCount = 0;
  let postedCount = 0;
  let fullyAmortizedCount = 0;
  let totalCost = money(0);
  let openingAccumulated = money(0);
  let openingNbv = money(0);
  let dueMonthlyCharge = money(0);
  let postedThisMonthTotal = money(0);
  let closingAccumulated = money(0);
  let closingNbv = money(0);

  for (const item of items) {
    if (item.status === 'due') dueCount += 1;
    if (item.status === 'posted') postedCount += 1;
    if (item.status === 'fully_amortized') fullyAmortizedCount += 1;
    totalCost = totalCost.plus(money(item.cost));
    openingAccumulated = openingAccumulated.plus(money(item.openingAccumulated));
    openingNbv = openingNbv.plus(money(item.openingNbv));
    if (item.status === 'due') dueMonthlyCharge = dueMonthlyCharge.plus(money(item.monthlyCharge));
    postedThisMonthTotal = postedThisMonthTotal.plus(money(item.postedThisMonthAmount));
    closingAccumulated = closingAccumulated.plus(money(item.closingAccumulated));
    closingNbv = closingNbv.plus(money(item.closingNbv));
  }

  return {
    assetCount: items.length,
    dueCount,
    postedCount,
    fullyAmortizedCount,
    totalCost: canonical(totalCost),
    openingAccumulated: canonical(openingAccumulated),
    openingNbv: canonical(openingNbv),
    dueMonthlyCharge: canonical(dueMonthlyCharge),
    postedThisMonthTotal: canonical(postedThisMonthTotal),
    closingAccumulated: canonical(closingAccumulated),
    closingNbv: canonical(closingNbv),
  };
}

// Pure deterministic monthly pre-flight analysis for fixed assets (214/1510/1610) and prepaid expenses (242/1300) (#13048).
// Computes exact decimal.js NBV roll-forwards and detects anomalies with 100% parity when AI is off.
export function buildDepreciationPreflight(input: {
  readonly month: string;
  readonly currency?: string | undefined;
  readonly assets: readonly DepreciationPreflightAssetInput[];
}): DepreciationPreflightSummary {
  const targetFirst = firstOfMonth(input.month);
  const monthShort = targetFirst.slice(0, 7);
  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';

  const anomalies: DepreciationPreflightAnomaly[] = [];
  const items: DepreciationPreflightItem[] = [];
  let heldBackCount = 0;
  let hasBlockingAnomaly = false;

  for (const asset of input.assets) {
    const startFirst = firstOfMonth(asset.startMonth);
    const endedFirst = asset.endedMonth !== null ? firstOfMonth(asset.endedMonth) : null;
    // Assets not yet in service in targetMonth (future start) and fixed assets already derecognized
    // by an executed disposal voucher in a prior month carry zero GL balance for targetMonth and are
    // excluded from active NBV roll-forward KPIs and the CSV TOTAL row.
    if (startFirst > targetFirst) continue;
    if (asset.disposalExecuted === true && endedFirst !== null && endedFirst < targetFirst) continue;

    const costDec = money(asset.cost);
    const broughtDec = money(asset.broughtForwardAmount ?? '0');

    let priorLive = money(0);
    let targetLive = money(0);
    const liveMonthSet = new Set<string>();
    for (const line of asset.livePostedMonths) {
      const mFirst = firstOfMonth(line.month);
      liveMonthSet.add(mFirst);
      if (mFirst < targetFirst) {
        priorLive = priorLive.plus(money(line.amount));
      } else if (mFirst === targetFirst) {
        targetLive = targetLive.plus(money(line.amount));
      }
    }

    const openingAccumDec = broughtDec.plus(priorLive);
    const openingNbvDec = costDec.minus(openingAccumDec);
    const openingAccumulated = canonical(openingAccumDec);
    const openingNbv = canonical(openingNbvDec);
    const alreadyPostedThisMonth = liveMonthSet.has(targetFirst);
    const postedThisMonthAmount = alreadyPostedThisMonth ? canonical(targetLive) : '0';
    const itemAnomalyCodes: DepreciationPreflightAnomalyCode[] = [];
    const primaryAccount = asset.accumulatedAccount ?? asset.assetAccount;

    // 1. Missing or invalid useful life (blocking).
    if (!Number.isInteger(asset.months) || asset.months <= 0) {
      hasBlockingAnomaly = true;
      itemAnomalyCodes.push('missing_useful_life');
      anomalies.push({
        code: 'missing_useful_life',
        severity: 'blocking',
        assetId: asset.id,
        assetName: asset.name,
        kind: asset.kind,
        account: primaryAccount,
      });
      const closingAccumDec = openingAccumDec.plus(money(postedThisMonthAmount));
      items.push({
        assetId: asset.id,
        kind: asset.kind,
        name: asset.name,
        assetAccount: asset.assetAccount,
        accumulatedAccount: asset.accumulatedAccount,
        expenseAccount: asset.expenseAccount,
        startMonth: startFirst.slice(0, 7),
        lastMonth: startFirst.slice(0, 7),
        months: asset.months,
        endedMonth: endedFirst ? endedFirst.slice(0, 7) : null,
        cost: canonical(costDec),
        openingAccumulated,
        openingNbv,
        monthlyCharge: '0',
        alreadyPostedThisMonth,
        postedThisMonthAmount,
        closingAccumulated: canonical(closingAccumDec),
        closingNbv: canonical(costDec.minus(closingAccumDec)),
        status: alreadyPostedThisMonth ? 'posted' : 'not_due',
        anomalyCodes: itemAnomalyCodes,
      });
      continue;
    }

    const sched: ScheduledAsset = {
      cost: canonical(costDec),
      startMonth: startFirst,
      months: asset.months,
      endedMonth: endedFirst,
      ...(asset.broughtForwardAmount !== undefined ? { broughtForwardAmount: asset.broughtForwardAmount } : {}),
      ...(asset.broughtForwardMonths !== undefined ? { broughtForwardMonths: asset.broughtForwardMonths } : {}),
    };
    const plannedLastFirst = lastMonth(sched);
    const scheduledAmount = monthAmount(sched, targetFirst, currency);
    const hasScheduledCharge = !money(scheduledAmount).isZero();
    const isHeldBack = !alreadyPostedThisMonth && asset.targetMonthReversed === true && endedFirst !== null && hasScheduledCharge;

    // 2. Mid-month disposal / early end in target month (warning: verify disposal day proration vs full-month convention).
    if (endedFirst !== null && endedFirst === targetFirst) {
      itemAnomalyCodes.push('mid_month_disposal_proration');
      anomalies.push({
        code: 'mid_month_disposal_proration',
        severity: 'warning',
        assetId: asset.id,
        assetName: asset.name,
        kind: asset.kind,
        account: primaryAccount,
      });
    }

    // 3. Already fully amortized / depreciated (info: net book value is actually <= 0).
    // Past-life assets with unposted prior months still hold positive opening NBV and remain
    // `not_due` with `unposted_prior_month_gap` rather than falsely claiming NBV = 0.
    const isFullyAmortized = !alreadyPostedThisMonth && openingNbvDec.lessThanOrEqualTo(0);
    if (isFullyAmortized && (endedFirst === null || endedFirst >= targetFirst)) {
      itemAnomalyCodes.push('already_fully_amortized');
      anomalies.push({
        code: 'already_fully_amortized',
        severity: 'info',
        assetId: asset.id,
        assetName: asset.name,
        kind: asset.kind,
        account: primaryAccount,
      });
    }

    // 4. Unposted prior-month gap (warning: scheduled months before targetMonth were never posted).
    const firstSched = firstScheduledMonth(sched);
    const prevMonth = addMonths(targetFirst, -1);
    const capEnd = endedFirst !== null && endedFirst < plannedLastFirst ? endedFirst : plannedLastFirst;
    const checkEnd = prevMonth < capEnd ? prevMonth : capEnd;
    if (firstSched <= checkEnd && openingNbvDec.greaterThan(0)) {
      const missingMonths: string[] = [];
      let cursor = firstSched;
      let guard = 0;
      while (cursor <= checkEnd && guard < 600) {
        if (!liveMonthSet.has(cursor) && !money(monthAmount(sched, cursor, currency)).isZero()) {
          missingMonths.push(cursor.slice(0, 7));
        }
        cursor = addMonths(cursor, 1);
        guard += 1;
      }
      if (missingMonths.length > 0) {
        itemAnomalyCodes.push('unposted_prior_month_gap');
        anomalies.push({
          code: 'unposted_prior_month_gap',
          severity: 'warning',
          assetId: asset.id,
          assetName: asset.name,
          kind: asset.kind,
          account: primaryAccount,
          missingMonths,
        });
      }
    }

    let status: DepreciationPreflightItemStatus;
    let monthlyCharge: Money = '0';
    if (alreadyPostedThisMonth) {
      status = 'posted';
    } else if (isHeldBack) {
      status = 'held_back';
      heldBackCount += 1;
    } else if (hasScheduledCharge && openingNbvDec.greaterThan(0)) {
      status = 'due';
      monthlyCharge = scheduledAmount;
    } else if (isFullyAmortized) {
      status = 'fully_amortized';
    } else {
      status = 'not_due';
    }

    const periodAddition = alreadyPostedThisMonth ? money(postedThisMonthAmount) : money(monthlyCharge);
    const closingAccumDec = openingAccumDec.plus(periodAddition);
    const closingNbvDec = costDec.minus(closingAccumDec);

    items.push({
      assetId: asset.id,
      kind: asset.kind,
      name: asset.name,
      assetAccount: asset.assetAccount,
      accumulatedAccount: asset.accumulatedAccount,
      expenseAccount: asset.expenseAccount,
      startMonth: startFirst.slice(0, 7),
      lastMonth: plannedLastFirst.slice(0, 7),
      months: asset.months,
      endedMonth: endedFirst ? endedFirst.slice(0, 7) : null,
      cost: canonical(costDec),
      openingAccumulated,
      openingNbv,
      monthlyCharge,
      alreadyPostedThisMonth,
      postedThisMonthAmount,
      closingAccumulated: canonical(closingAccumDec),
      closingNbv: canonical(closingNbvDec),
      status,
      anomalyCodes: itemAnomalyCodes,
    });
  }

  const fixedAssets = summarizeKind(items.filter((i) => i.kind === 'fixed_asset'));
  const prepaidCosts = summarizeKind(items.filter((i) => i.kind === 'prepaid_cost'));
  const allSummary = summarizeKind(items);

  return {
    month: monthShort,
    currency,
    totalCost: allSummary.totalCost,
    openingAccumulated: allSummary.openingAccumulated,
    openingNbv: allSummary.openingNbv,
    dueMonthlyCharge: allSummary.dueMonthlyCharge,
    postedThisMonthTotal: allSummary.postedThisMonthTotal,
    closingAccumulated: allSummary.closingAccumulated,
    closingNbv: allSummary.closingNbv,
    dueCount: allSummary.dueCount,
    postedCount: allSummary.postedCount,
    fullyAmortizedCount: allSummary.fullyAmortizedCount,
    heldBackCount,
    fixedAssets,
    prepaidCosts,
    anomalies,
    items,
    canPrepareProposal: allSummary.dueCount > 0 && !hasBlockingAnomaly,
  };
}

// Formula-safe RFC-4180 CRLF UTF-8 BOM workpaper CSV builder for monthly depreciation & prepaid amortization (#13048).
const CSV_UTF8_BOM = '\uFEFF';
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const LEADING_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const CSV_NEEDS_QUOTE_RE = /[",;\t\r\n]/;
const CANONICAL_DEC_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

export function neutralizeWorkpaperCsvText(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_MASK_RE, '');
  if (FORMULA_PREFIX_RE.test(raw) || FORMULA_PREFIX_RE.test(raw.trimStart()) || FORMULA_PREFIX_RE.test(unmasked)) {
    return `'${raw}`;
  }
  return raw;
}

export function escapeWorkpaperCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeWorkpaperCsvText(raw ?? '');
  if (CSV_NEEDS_QUOTE_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function formatWorkpaperDecimalCell(raw: Money): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '0';
  if (CANONICAL_DEC_RE.test(trimmed)) {
    return trimmed === '-0' ? '0' : trimmed;
  }
  try {
    const canon = canonical(money(trimmed));
    return CANONICAL_DEC_RE.test(canon) ? canon : escapeWorkpaperCsvCell(raw);
  } catch {
    return escapeWorkpaperCsvCell(raw);
  }
}

export interface DepreciationWorkpaperCsvLabels {
  readonly headers?: Partial<Record<
    | 'month'
    | 'name'
    | 'kind'
    | 'assetAccount'
    | 'accumulatedAccount'
    | 'expenseAccount'
    | 'startMonth'
    | 'lastMonth'
    | 'months'
    | 'status'
    | 'cost'
    | 'openingAccumulated'
    | 'openingNbv'
    | 'monthlyCharge'
    | 'postedThisMonth'
    | 'closingAccumulated'
    | 'closingNbv'
    | 'currency'
    | 'anomalies',
    string
  >> | undefined;
  readonly totalRowLabel?: string | undefined;
}

const DEFAULT_WORKPAPER_HEADERS = {
  month: 'Month',
  name: 'Asset / Prepaid Name',
  kind: 'Kind',
  assetAccount: 'Asset Account',
  accumulatedAccount: 'Accumulated Account',
  expenseAccount: 'Expense Account',
  startMonth: 'Start Month',
  lastMonth: 'Last Month',
  months: 'Useful Life (Months)',
  status: 'Status',
  cost: 'Cost',
  openingAccumulated: 'Opening Accumulated',
  openingNbv: 'Opening NBV',
  monthlyCharge: 'Monthly Charge Due',
  postedThisMonth: 'Posted This Month',
  closingAccumulated: 'Closing Accumulated',
  closingNbv: 'Closing NBV',
  currency: 'Currency',
  anomalies: 'Pre-flight Anomalies',
} as const;

export function buildDepreciationWorkpaperCsv(
  summary: Pick<
    DepreciationPreflightSummary,
    | 'month'
    | 'currency'
    | 'totalCost'
    | 'openingAccumulated'
    | 'openingNbv'
    | 'dueMonthlyCharge'
    | 'postedThisMonthTotal'
    | 'closingAccumulated'
    | 'closingNbv'
    | 'items'
  >,
  labels?: DepreciationWorkpaperCsvLabels,
): string {
  const h = { ...DEFAULT_WORKPAPER_HEADERS, ...labels?.headers };
  const headerRow = [
    h.month,
    h.name,
    h.kind,
    h.assetAccount,
    h.accumulatedAccount,
    h.expenseAccount,
    h.startMonth,
    h.lastMonth,
    h.months,
    h.status,
    h.cost,
    h.openingAccumulated,
    h.openingNbv,
    h.monthlyCharge,
    h.postedThisMonth,
    h.closingAccumulated,
    h.closingNbv,
    h.currency,
    h.anomalies,
  ];
  const lines: string[] = [headerRow.map(escapeWorkpaperCsvCell).join(',')];

  for (const item of summary.items) {
    lines.push(
      [
        escapeWorkpaperCsvCell(summary.month),
        escapeWorkpaperCsvCell(item.name),
        escapeWorkpaperCsvCell(item.kind),
        escapeWorkpaperCsvCell(item.assetAccount),
        escapeWorkpaperCsvCell(item.accumulatedAccount ?? ''),
        escapeWorkpaperCsvCell(item.expenseAccount),
        escapeWorkpaperCsvCell(item.startMonth),
        escapeWorkpaperCsvCell(item.lastMonth),
        String(Number.isInteger(item.months) ? item.months : 0),
        escapeWorkpaperCsvCell(item.status),
        formatWorkpaperDecimalCell(item.cost),
        formatWorkpaperDecimalCell(item.openingAccumulated),
        formatWorkpaperDecimalCell(item.openingNbv),
        formatWorkpaperDecimalCell(item.monthlyCharge),
        formatWorkpaperDecimalCell(item.postedThisMonthAmount),
        formatWorkpaperDecimalCell(item.closingAccumulated),
        formatWorkpaperDecimalCell(item.closingNbv),
        escapeWorkpaperCsvCell(summary.currency),
        escapeWorkpaperCsvCell(item.anomalyCodes.join('; ')),
      ].join(','),
    );
  }

  lines.push(
    [
      escapeWorkpaperCsvCell(summary.month),
      escapeWorkpaperCsvCell(labels?.totalRowLabel ?? 'TOTAL'),
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      formatWorkpaperDecimalCell(summary.totalCost),
      formatWorkpaperDecimalCell(summary.openingAccumulated),
      formatWorkpaperDecimalCell(summary.openingNbv),
      formatWorkpaperDecimalCell(summary.dueMonthlyCharge),
      formatWorkpaperDecimalCell(summary.postedThisMonthTotal),
      formatWorkpaperDecimalCell(summary.closingAccumulated),
      formatWorkpaperDecimalCell(summary.closingNbv),
      escapeWorkpaperCsvCell(summary.currency),
      '',
    ].join(','),
  );

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}
