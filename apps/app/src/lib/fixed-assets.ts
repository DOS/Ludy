// The register of fixed assets and prepaid costs (#919): the form's defaults and checks, the months offered for a
// depreciation and the label of a month. The kernel decides every rule again (modules/finance/src/fixed-assets.ts);
// these only spare a round trip.
import type { FixedAsset, FixedAssetCreate, UnregisteredAsset } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { amountUnits, normalizeAmount } from './vouchers.ts';

export type FixedAssetKind = FixedAssetCreate['kind'];
export type FixedAssetTabFilter = 'all' | 'prepaid' | 'fixed_asset';

export interface FixedAssetSummary {
  count: number;
  activeCount: number;
  endedCount: number;
  totalCost: string;
  totalPosted: string;
  totalRemaining: string;
  estimatedMonthlyCharge: string;
}

export interface UnregisteredAssetKindCounts {
  total: number;
  fixedAssetCount: number;
  prepaidCount: number;
}

export interface FixedAssetForm {
  kind: FixedAssetKind;
  name: string;
  cost: string;
  assetAccount: string;
  accumulatedAccount: string;
  expenseAccount: string;
  startMonth: string;
  months: string;
  // An asset carried in with the opening balances (#6763): what the opening entry carries as accumulated depreciation and the months of use that covers. Both empty for an asset bought after the books began.
  broughtAmount?: string;
  broughtMonths?: string;
  // The approved purchase line the entry comes from (#6641), when it comes from one; the kernel then checks the account and the cost against the line.
  source?: { documentId: string; lineNo: number } | null;
}

export type FixedAssetFormProblem = 'name' | 'cost' | 'accounts' | 'startMonth' | 'months' | 'broughtForward';

// The usual accounts of each kind under TT133: a machine on 2111 depreciated through 2141, a prepaid cost on 242;
// both to general and administrative expenses (6422) until the user picks another.
export function defaultAccounts(kind: FixedAssetKind): Pick<FixedAssetForm, 'assetAccount' | 'accumulatedAccount' | 'expenseAccount'> {
  return kind === 'fixed_asset'
    ? { assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422' }
    : { assetAccount: '242', accumulatedAccount: '', expenseAccount: '6422' };
}

const MONTH = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;
const WHOLE = /^\d{1,15}$/;

function accountsFit(form: FixedAssetForm): boolean {
  const { kind, assetAccount: a, accumulatedAccount: acc, expenseAccount: e } = form;
  const expense = /^[68]/.test(e) || e.startsWith('154');
  if (kind === 'fixed_asset') return (a.startsWith('211') || a.startsWith('213')) && acc.startsWith('214') && expense;
  return a.startsWith('242') && acc.trim() === '' && expense;
}

// The form's checks in the order it shows the fields; each problem sits under its field (DESIGN.md §4.2, #2004), the
// accounts' under the last account field.
export const FIXED_ASSET_FORM_FIELDS: readonly FixedAssetFormProblem[] = ['name', 'cost', 'accounts', 'startMonth', 'months', 'broughtForward'];

export function fixedAssetFieldProblem(form: FixedAssetForm, field: FixedAssetFormProblem): boolean {
  switch (field) {
    case 'name':
      return form.name.trim() === '';
    case 'cost': {
      const cost = normalizeAmount(form.cost);
      return !WHOLE.test(cost) || !/[1-9]/.test(cost);
    }
    case 'accounts':
      return !accountsFit(form);
    case 'startMonth':
      return !MONTH.test(form.startMonth);
    case 'months': {
      const months = Number(form.months);
      return !/^\d{1,3}$/.test(form.months.trim()) || months < 1 || months > 600;
    }
    case 'broughtForward':
      return broughtForwardProblem(form);
  }
}

// What the opening entry carries for the asset, as typed: both or neither, and (for a fixed asset only) an amount above 0 and not above the cost, with months of use from 1 to the months of use; the whole cost exactly
// when every month is used. The kernel checks the rest against the books' start (the months must run exactly to it).
function broughtForwardProblem(form: FixedAssetForm): boolean {
  const amountText = normalizeAmount(form.broughtAmount ?? '');
  const monthsText = (form.broughtMonths ?? '').trim();
  // A prepaid cost carries nothing in this way (its panel is not shown, and the input leaves the fields out).
  if (form.kind !== 'fixed_asset' || (amountText === '' && monthsText === '')) return false;
  const amount = amountUnits(amountText);
  const months = Number(monthsText);
  const cost = amountUnits(normalizeAmount(form.cost));
  const total = Number(form.months);
  if (amount === null || amount <= 0n || !/^\d{1,3}$/.test(monthsText) || months < 1) return true;
  if (cost !== null && amount > cost) return true;
  if (Number.isInteger(total) && total >= 1) {
    if (months > total) return true;
    if (cost !== null && (months === total) !== (amount === cost)) return true;
  }
  return false;
}

// The first problem of the form, or null when it can be sent.
export function fixedAssetFormProblem(form: FixedAssetForm): FixedAssetFormProblem | null {
  return FIXED_ASSET_FORM_FIELDS.find((field) => fixedAssetFieldProblem(form, field)) ?? null;
}

// The input of finance.fixed_asset.create for a form without a problem.
export function fixedAssetInput(form: FixedAssetForm): FixedAssetCreate {
  return {
    kind: form.kind,
    name: form.name.trim(),
    cost: normalizeAmount(form.cost),
    assetAccount: form.assetAccount.trim(),
    accumulatedAccount: form.kind === 'fixed_asset' ? form.accumulatedAccount.trim() : null,
    expenseAccount: form.expenseAccount.trim(),
    startMonth: form.startMonth,
    months: Number(form.months),
    ...(form.kind === 'fixed_asset' && (form.broughtMonths ?? '').trim() !== '' ? { broughtForward: { amount: normalizeAmount(form.broughtAmount ?? ''), months: Number(form.broughtMonths) } } : {}),
    ...(form.source ? { source: { documentId: form.source.documentId, lineNo: form.source.lineNo } } : {}),
  };
}

// Whether the screen offers a new entry for a line the register does not know (#6654): not for the line of an adjustment invoice, which changes the cost of an asset that is already there (Circular 45/2013/TT-BTC); the
// line is still listed, with a note, so a person sees it.
export const canEnterFromLine = (line: Pick<UnregisteredAsset, 'adjustment'>): boolean => !line.adjustment;

// The form for an entry made from a purchase line the register does not know yet (#6641): the line gives the name, the cost, the asset account and the month of the invoice; the person gives the months
// of use (left empty, so the form cannot be sent without them). The kind follows the account (242 is a prepaid cost), and the accumulated and expense accounts are the usual ones for it.
export function formFromUnregistered(line: UnregisteredAsset): FixedAssetForm {
  return {
    kind: line.kind,
    name: line.description.trim().slice(0, 500),
    cost: line.amount,
    ...defaultAccounts(line.kind),
    // An intangible asset (213) is depreciated through 2143, a tangible one through 2141.
    ...(line.account.startsWith('213') ? { accumulatedAccount: '2143' } : {}),
    assetAccount: line.account,
    startMonth: line.invoiceDate.slice(0, 7),
    months: '',
    source: { documentId: line.documentId, lineNo: line.lineNo },
  };
}

// 'YYYY-MM' of a 'YYYY-MM-DD' date, and the month before it: a month is depreciated once it has ended, so the one
// before today is offered first.
export function previousMonth(today: string): string {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

// The last twelve months up to the given one, newest first.
export function recentMonths(last: string, count = 12): string[] {
  const out: string[] = [];
  let y = Number(last.slice(0, 4));
  let m = Number(last.slice(5, 7));
  for (let i = 0; i < count; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}

// MM/YYYY, as Vietnamese books write a month.
export function monthLabel(month: string): string {
  return `${month.slice(5, 7)}/${month.slice(0, 4)}`;
}

// The asset in the register a new entry looks like (#3607): the same name (case and surrounding spaces ignored) and the
// same cost, compared as amounts. One that was stopped early no longer counts: buying the same printer again is not a
// second entry of the first. Only a hint shown while typing.
export function findDuplicateAsset<T extends { name: string; cost: string; ended: unknown }>(assets: readonly T[], name: string, cost: string): T | null {
  const wanted = name.trim().toLocaleLowerCase();
  const units = amountUnits(cost);
  if (wanted === '' || units === null || units <= 0n) return null;
  return assets.find((a) => !a.ended && a.name.trim().toLocaleLowerCase() === wanted && amountUnits(a.cost) === units) ?? null;
}

// Tab filtering and default kind for the split Fixed Assets (TK 211/213) / Prepaid Tools (TK 242) view (#8105).
export function filterFixedAssetsByTab<T extends Pick<FixedAsset, 'kind'>>(assets: readonly T[], tab: FixedAssetTabFilter): T[] {
  if (tab === 'all') return [...assets];
  if (tab === 'prepaid') return assets.filter((a) => a.kind === 'prepaid_cost');
  return assets.filter((a) => a.kind === 'fixed_asset');
}

export function defaultKindForTab(tab: FixedAssetTabFilter): FixedAssetKind {
  return tab === 'prepaid' ? 'prepaid_cost' : 'fixed_asset';
}

function canonicalAmount(value: InstanceType<typeof Decimal>): string {
  return value.isZero() ? '0' : value.toFixed();
}

function monthsBetweenYm(a: string, b: string): number {
  const ay = Number(a.slice(0, 4));
  const am = Number(a.slice(5, 7));
  const by = Number(b.slice(0, 4));
  const bm = Number(b.slice(5, 7));
  return (by - ay) * 12 + (bm - am);
}

function estimateAssetMonthlyCharge(
  asset: Pick<FixedAsset, 'cost' | 'remaining' | 'startMonth' | 'months' | 'ended' | 'broughtForward'>,
  referenceMonth?: string,
): InstanceType<typeof Decimal> {
  if (asset.ended !== null) return money('0');
  const remaining = money(asset.remaining);
  if (remaining.lessThanOrEqualTo(0) || asset.months <= 0) return money('0');

  const used = asset.broughtForward?.months ?? 0;
  const left = asset.months - used;
  if (left <= 0) return money('0');
  const toSpread = money(asset.cost).minus(money(asset.broughtForward?.amount ?? '0'));
  if (toSpread.lessThanOrEqualTo(0)) return money('0');

  if (referenceMonth !== undefined) {
    const index = monthsBetweenYm(asset.startMonth, referenceMonth);
    if (index < used || index >= asset.months) return money('0');
    const base = toSpread.dividedBy(left).toDecimalPlaces(0, Decimal.ROUND_DOWN);
    const scheduled = index < asset.months - 1 ? base : toSpread.minus(base.times(left - 1));
    return scheduled.greaterThan(remaining) ? remaining : scheduled;
  }

  const monthly = toSpread.dividedBy(left).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  return monthly.greaterThan(remaining) ? remaining : monthly;
}

// Mirrors modules/finance/src/domain/fixed-assets-summary.ts using decimal.js via @ludy/l10n-vn (#8105).
export function summarizeFixedAssets(
  assets: readonly Pick<FixedAsset, 'kind' | 'cost' | 'posted' | 'remaining' | 'startMonth' | 'months' | 'ended' | 'broughtForward'>[],
  filterKind: FixedAssetTabFilter = 'all',
  referenceMonth?: string,
): FixedAssetSummary {
  const filtered = filterFixedAssetsByTab(assets, filterKind);
  let activeCount = 0;
  let endedCount = 0;
  let totalCost: InstanceType<typeof Decimal> = money('0');
  let totalPosted: InstanceType<typeof Decimal> = money('0');
  let totalRemaining: InstanceType<typeof Decimal> = money('0');
  let estimatedMonthlyCharge: InstanceType<typeof Decimal> = money('0');

  for (const asset of filtered) {
    if (asset.ended !== null) {
      endedCount += 1;
    } else {
      activeCount += 1;
    }
    totalCost = totalCost.plus(money(asset.cost));
    totalPosted = totalPosted.plus(money(asset.posted));
    totalRemaining = totalRemaining.plus(money(asset.remaining));
    estimatedMonthlyCharge = estimatedMonthlyCharge.plus(estimateAssetMonthlyCharge(asset, referenceMonth));
  }

  return {
    count: filtered.length,
    activeCount,
    endedCount,
    totalCost: canonicalAmount(totalCost),
    totalPosted: canonicalAmount(totalPosted),
    totalRemaining: canonicalAmount(totalRemaining),
    estimatedMonthlyCharge: canonicalAmount(estimatedMonthlyCharge),
  };
}

export function countUnregisteredByKind(lines: readonly Pick<UnregisteredAsset, 'account'>[]): UnregisteredAssetKindCounts {
  let fixedAssetCount = 0;
  let prepaidCount = 0;
  for (const line of lines) {
    const account = line.account.trim();
    if (account.startsWith('242')) {
      prepaidCount += 1;
    } else if (account.startsWith('211') || account.startsWith('213')) {
      fixedAssetCount += 1;
    }
  }
  return {
    total: lines.length,
    fixedAssetCount,
    prepaidCount,
  };
}
