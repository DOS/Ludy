// The register of fixed assets and prepaid costs (#919): the form's defaults and checks, the months offered for a
// depreciation and the label of a month. The kernel decides every rule again (modules/finance/src/fixed-assets.ts);
// these only spare a round trip.
import { isInternationalRegime, type AccountingRegime, type FixedAsset, type FixedAssetCreate, type UnregisteredAsset } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import type { Locale } from '../i18n/locale.ts';
import { showDecimal } from './decimal-input.ts';
import { amountUnits, isVoucherAmount, minorUnitsOf, normalizeAmount } from './vouchers.ts';

export type FixedAssetKind = FixedAssetCreate['kind'];
export type FixedAssetTabFilter = 'all' | 'prepaid' | 'fixed_asset';
export const FIXED_ASSET_STATUS_FILTERS = [
  'all',
  'active',
  'fully_depreciated',
  'ended',
  'disposal_pending',
] as const;
export type FixedAssetStatusFilter = (typeof FIXED_ASSET_STATUS_FILTERS)[number];
export type FixedAssetLifecycleStatus = Exclude<FixedAssetStatusFilter, 'all'>;

export interface FixedAssetStatusCounts {
  all: number;
  active: number;
  fully_depreciated: number;
  ended: number;
  disposal_pending: number;
}

export interface FixedAssetFilterOptions {
  tab?: FixedAssetTabFilter | undefined;
  status?: FixedAssetStatusFilter | undefined;
  query?: string | undefined;
}

export type FilterableFixedAsset = Pick<
  FixedAsset,
  'kind' | 'name' | 'assetAccount' | 'accumulatedAccount' | 'expenseAccount' | 'remaining' | 'ended' | 'disposal'
> & {
  id?: string | undefined;
  code?: string | null | undefined;
  description?: string | null | undefined;
  notes?: string | null | undefined;
};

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
  costLocale?: Locale | undefined;
  assetAccount: string;
  accumulatedAccount: string;
  expenseAccount: string;
  startMonth: string;
  months: string;
  // An asset carried in with the opening balances (#6763): what the opening entry carries as accumulated depreciation and the months of use that covers. Both empty for an asset bought after the books began.
  broughtAmount?: string;
  broughtAmountLocale?: Locale | undefined;
  broughtMonths?: string;
  // The approved purchase line the entry comes from (#6641), when it comes from one; the kernel then checks the account and the cost against the line.
  source?: { documentId: string; lineNo: number } | null;
}

export type FixedAssetFormProblem = 'name' | 'cost' | 'accounts' | 'startMonth' | 'months' | 'broughtForward';

export interface FixedAssetValidationOptions {
  currency?: string | undefined;
  locale?: Locale | undefined;
  regime?: AccountingRegime | undefined;
}

// Default accounts of each kind by accounting regime:
// - International (us_gaap, uk_gaap, ifrs_sme): PPE 1500 / Accumulated Depreciation 1510, Prepaid 1300; Admin expense 6200.
// - Vietnam (tt133, tt99): machine on 2111 depreciated through 2141, prepaid cost on 242; G&A expense 6422.
export function defaultAccounts(
  kind: FixedAssetKind,
  regime?: AccountingRegime,
): Pick<FixedAssetForm, 'assetAccount' | 'accumulatedAccount' | 'expenseAccount'> {
  if (regime !== undefined && isInternationalRegime(regime)) {
    return kind === 'fixed_asset'
      ? { assetAccount: '1500', accumulatedAccount: '1510', expenseAccount: '6200' }
      : { assetAccount: '1300', accumulatedAccount: '', expenseAccount: '6200' };
  }
  return kind === 'fixed_asset'
    ? { assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422' }
    : { assetAccount: '242', accumulatedAccount: '', expenseAccount: '6422' };
}

const MONTH = /^(20\d{2}|2100)-(0[1-9]|1[0-2])$/;

export function accountsFit(form: FixedAssetForm, regime?: AccountingRegime): boolean {
  const a = form.assetAccount.trim();
  const acc = form.accumulatedAccount.trim();
  const e = form.expenseAccount.trim();
  if (regime !== undefined && isInternationalRegime(regime)) {
    const expense = e !== '8900' && (/^(?:[568]|71|79)/.test(e) || e === '1220');
    if (form.kind === 'fixed_asset') {
      return ((a === '1500' && acc === '1510') || (a === '1600' && acc === '1610')) && expense;
    }
    return a === '1300' && acc === '' && expense;
  }
  const expense = /^[68]/.test(e) || e.startsWith('154');
  if (form.kind === 'fixed_asset') return (a.startsWith('211') || a.startsWith('213')) && acc.startsWith('214') && expense;
  return a.startsWith('242') && acc === '' && expense;
}

// The form's checks in the order it shows the fields; each problem sits under its field (DESIGN.md §4.2, #2004), the
// accounts' under the last account field.
export const FIXED_ASSET_FORM_FIELDS: readonly FixedAssetFormProblem[] = ['name', 'cost', 'accounts', 'startMonth', 'months', 'broughtForward'];

export function fixedAssetFieldProblem(
  form: FixedAssetForm,
  field: FixedAssetFormProblem,
  options?: FixedAssetValidationOptions,
): boolean {
  const currency = options?.currency ?? 'VND';
  const locale = options?.locale;
  switch (field) {
    case 'name':
      return form.name.trim() === '';
    case 'cost': {
      const cost = normalizeAmount(form.cost, currency, form.costLocale ?? locale);
      return !isVoucherAmount(cost, currency);
    }
    case 'accounts':
      return !accountsFit(form, options?.regime);
    case 'startMonth':
      return !MONTH.test(form.startMonth);
    case 'months': {
      const months = Number(form.months);
      return !/^\d{1,3}$/.test(form.months.trim()) || months < 1 || months > 600;
    }
    case 'broughtForward':
      return broughtForwardProblem(form, options);
  }
}

// What the opening entry carries for the asset, as typed: both or neither, and (for a fixed asset only) an amount above 0 and not above the cost, with months of use from 1 to the months of use; the whole cost exactly
// when every month is used. The kernel checks the rest against the books' start (the months must run exactly to it).
function broughtForwardProblem(form: FixedAssetForm, options?: FixedAssetValidationOptions): boolean {
  const currency = options?.currency ?? 'VND';
  const locale = options?.locale;
  const amountText = normalizeAmount(form.broughtAmount ?? '', currency, form.broughtAmountLocale ?? locale);
  const monthsText = (form.broughtMonths ?? '').trim();
  // A prepaid cost carries nothing in this way (its panel is not shown, and the input leaves the fields out).
  if (form.kind !== 'fixed_asset' || (amountText === '' && monthsText === '')) return false;
  if (!isVoucherAmount(amountText, currency) || !/^\d{1,3}$/.test(monthsText)) return true;
  const months = Number(monthsText);
  if (months < 1) return true;
  const amount = money(amountText);
  const costText = normalizeAmount(form.cost, currency, form.costLocale ?? locale);
  const cost = isVoucherAmount(costText, currency) ? money(costText) : null;
  const total = Number(form.months);
  if (cost !== null && amount.greaterThan(cost)) return true;
  if (Number.isInteger(total) && total >= 1) {
    if (months > total) return true;
    if (cost !== null && (months === total) !== amount.equals(cost)) return true;
  }
  return false;
}

// The first problem of the form, or null when it can be sent.
export function fixedAssetFormProblem(
  form: FixedAssetForm,
  options?: FixedAssetValidationOptions,
): FixedAssetFormProblem | null {
  return FIXED_ASSET_FORM_FIELDS.find((field) => fixedAssetFieldProblem(form, field, options)) ?? null;
}

// The input of finance.fixed_asset.create for a form without a problem.
export function fixedAssetInput(form: FixedAssetForm, options?: FixedAssetValidationOptions): FixedAssetCreate {
  const currency = options?.currency ?? 'VND';
  const locale = options?.locale;
  return {
    kind: form.kind,
    name: form.name.trim(),
    cost: normalizeAmount(form.cost, currency, form.costLocale ?? locale),
    assetAccount: form.assetAccount.trim(),
    accumulatedAccount: form.kind === 'fixed_asset' ? form.accumulatedAccount.trim() : null,
    expenseAccount: form.expenseAccount.trim(),
    startMonth: form.startMonth,
    months: Number(form.months),
    ...(form.kind === 'fixed_asset' && (form.broughtMonths ?? '').trim() !== ''
      ? {
          broughtForward: {
            amount: normalizeAmount(form.broughtAmount ?? '', currency, form.broughtAmountLocale ?? locale),
            months: Number(form.broughtMonths),
          },
        }
      : {}),
    ...(form.source ? { source: { documentId: form.source.documentId, lineNo: form.source.lineNo } } : {}),
  };
}

// Whether the screen offers a new entry for a line the register does not know (#6654): not for the line of an adjustment invoice, which changes the cost of an asset that is already there (Circular 45/2013/TT-BTC); the
// line is still listed, with a note, so a person sees it.
export const canEnterFromLine = (line: Pick<UnregisteredAsset, 'adjustment'>): boolean => !line.adjustment;

// The form for an entry made from a purchase line the register does not know yet (#6641): the line gives the name, the cost, the asset account and the month of the invoice; the person gives the months
// of use (left empty, so the form cannot be sent without them). The kind follows the account, and the accumulated and expense accounts follow the active regime.
export function formFromUnregistered(
  line: UnregisteredAsset,
  regime?: AccountingRegime,
  options?: { currency?: string | undefined; locale?: Locale | undefined },
): FixedAssetForm {
  const intlAccount = line.account === '1500' || line.account === '1600' || line.account === '1300';
  const intl = (regime !== undefined && isInternationalRegime(regime)) || (regime === undefined && intlAccount);
  const effectiveRegime: AccountingRegime | undefined = intl ? (regime ?? 'us_gaap') : regime;
  const accumulatedOverride = intl
    ? line.account === '1600'
      ? { accumulatedAccount: '1610' }
      : {}
    : line.account.startsWith('213')
      ? { accumulatedAccount: '2143' }
      : {};
  const currency = options?.currency ?? 'VND';
  const cost =
    options?.locale !== undefined && minorUnitsOf(currency) > 0
      ? showDecimal(line.amount, options.locale)
      : line.amount;
  return {
    kind: line.kind,
    name: line.description.trim().slice(0, 500),
    cost,
    ...(options?.locale ? { costLocale: options.locale } : {}),
    ...defaultAccounts(line.kind, effectiveRegime),
    ...accumulatedOverride,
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
export function findDuplicateAsset<T extends { name: string; cost: string; ended: unknown }>(
  assets: readonly T[],
  name: string,
  cost: string,
  currency = 'VND',
  locale?: Locale,
): T | null {
  const wanted = name.trim().toLocaleLowerCase();
  const normalized = normalizeAmount(cost, currency, locale);
  if (wanted === '' || !isVoucherAmount(normalized, currency)) return null;
  const units = amountUnits(normalized, currency);
  if (units === null || units <= 0n) return null;
  return assets.find((a) => !a.ended && a.name.trim().toLocaleLowerCase() === wanted && amountUnits(a.cost, currency) === units) ?? null;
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

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function parseDecimalSafe(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !STRICT_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() ? dec : null;
  } catch {
    return null;
  }
}

export function isFixedAssetDisposalPending(
  asset: Pick<FixedAsset, 'kind' | 'ended' | 'disposal'>,
): boolean {
  return (
    asset.ended !== null &&
    asset.kind === 'fixed_asset' &&
    (asset.disposal === 'waiting' || asset.disposal === 'can_propose')
  );
}

export function isFixedAssetFullyDepreciated(
  asset: Pick<FixedAsset, 'ended' | 'remaining'>,
): boolean {
  if (asset.ended !== null) return false;
  const remaining = parseDecimalSafe(asset.remaining);
  return remaining !== null && remaining.lessThanOrEqualTo(0);
}

export function isFixedAssetActive(
  asset: Pick<FixedAsset, 'ended' | 'remaining'>,
): boolean {
  if (asset.ended !== null) return false;
  const remaining = parseDecimalSafe(asset.remaining);
  return remaining === null || remaining.greaterThan(0);
}

export function deriveFixedAssetStatus(
  asset: Pick<FixedAsset, 'kind' | 'ended' | 'remaining' | 'disposal'>,
): FixedAssetLifecycleStatus {
  if (isFixedAssetDisposalPending(asset)) return 'disposal_pending';
  if (asset.ended !== null) return 'ended';
  if (isFixedAssetFullyDepreciated(asset)) return 'fully_depreciated';
  return 'active';
}

export function matchesFixedAssetStatus(
  asset: Pick<FixedAsset, 'kind' | 'ended' | 'remaining' | 'disposal'>,
  status: FixedAssetStatusFilter,
): boolean {
  switch (status) {
    case 'all':
      return true;
    case 'active':
      return isFixedAssetActive(asset);
    case 'fully_depreciated':
      return isFixedAssetFullyDepreciated(asset);
    case 'ended':
      return asset.ended !== null;
    case 'disposal_pending':
      return isFixedAssetDisposalPending(asset);
  }
}

/**
 * Normalizes Vietnamese and Latin text for diacritic-insensitive substring search:
 * strips NFD combining marks, maps d/D with stroke to d, lowercases, and collapses whitespace.
 */
export function normalizeFixedAssetSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchesFixedAssetSearch(
  asset: Pick<
    FilterableFixedAsset,
    'id' | 'code' | 'name' | 'assetAccount' | 'accumulatedAccount' | 'expenseAccount' | 'ended' | 'description' | 'notes'
  >,
  query: string,
): boolean {
  const trimmedRaw = query.trim();
  if (trimmedRaw === '') return true;
  if (asset.id && trimmedRaw.toLowerCase() === asset.id.toLowerCase()) {
    return true;
  }
  const normalizedQuery = normalizeFixedAssetSearchText(trimmedRaw);
  if (normalizedQuery === '') return true;
  const tokens = normalizedQuery.split(' ');
  const haystack = normalizeFixedAssetSearchText(
    [
      asset.name,
      asset.code,
      asset.assetAccount,
      asset.accumulatedAccount,
      asset.expenseAccount,
      asset.ended?.reason,
      asset.description,
      asset.notes,
    ]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(' '),
  );
  return tokens.every((token) => haystack.includes(token));
}

export function filterFixedAssets<T extends FilterableFixedAsset>(
  assets: readonly T[],
  options: FixedAssetFilterOptions,
): T[] {
  const tab = options.tab ?? 'all';
  const status = options.status ?? 'all';
  const query = options.query ?? '';
  const byTab = filterFixedAssetsByTab(assets, tab);
  const normalizedQuery = normalizeFixedAssetSearchText(query);
  if (status === 'all' && normalizedQuery === '') {
    return byTab;
  }
  return byTab.filter(
    (asset) =>
      matchesFixedAssetStatus(asset, status) &&
      (normalizedQuery === '' || matchesFixedAssetSearch(asset, normalizedQuery)),
  );
}

export function countFixedAssetsByStatus(
  assets: readonly Pick<FixedAsset, 'kind' | 'ended' | 'remaining' | 'disposal'>[],
): FixedAssetStatusCounts {
  let active = 0;
  let fullyDepreciated = 0;
  let ended = 0;
  let disposalPending = 0;

  for (const asset of assets) {
    if (asset.ended !== null) {
      ended += 1;
      if (isFixedAssetDisposalPending(asset)) {
        disposalPending += 1;
      }
    } else if (isFixedAssetFullyDepreciated(asset)) {
      fullyDepreciated += 1;
    } else {
      active += 1;
    }
  }

  return {
    all: assets.length,
    active,
    fully_depreciated: fullyDepreciated,
    ended,
    disposal_pending: disposalPending,
  };
}

function canonicalAmount(value: InstanceType<typeof Decimal>): string {
  if (value.isZero()) return '0';
  const fixed = value.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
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
  bookCurrency = 'VND',
): InstanceType<typeof Decimal> {
  if (asset.ended !== null) return money('0');
  const remaining = money(asset.remaining);
  if (remaining.lessThanOrEqualTo(0) || asset.months <= 0) return money('0');

  const used = asset.broughtForward?.months ?? 0;
  const left = asset.months - used;
  if (left <= 0) return money('0');
  const toSpread = money(asset.cost).minus(money(asset.broughtForward?.amount ?? '0'));
  if (toSpread.lessThanOrEqualTo(0)) return money('0');
  const scale = minorUnitsOf(bookCurrency);

  if (referenceMonth !== undefined) {
    const index = monthsBetweenYm(asset.startMonth, referenceMonth);
    if (index < used || index >= asset.months) return money('0');
    const base = toSpread.dividedBy(left).toDecimalPlaces(scale, Decimal.ROUND_DOWN);
    const scheduled = index < asset.months - 1 ? base : toSpread.minus(base.times(left - 1));
    return scheduled.greaterThan(remaining) ? remaining : scheduled;
  }

  const monthly = toSpread.dividedBy(left).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
  return monthly.greaterThan(remaining) ? remaining : monthly;
}

// Mirrors modules/finance/src/domain/fixed-assets-summary.ts using decimal.js via @ludy/l10n-vn (#8105).
export function summarizeFixedAssets(
  assets: readonly Pick<FixedAsset, 'kind' | 'cost' | 'posted' | 'remaining' | 'startMonth' | 'months' | 'ended' | 'broughtForward'>[],
  filterKind: FixedAssetTabFilter = 'all',
  referenceMonth?: string,
  bookCurrency = 'VND',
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
    estimatedMonthlyCharge = estimatedMonthlyCharge.plus(estimateAssetMonthlyCharge(asset, referenceMonth, bookCurrency));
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
    if (account.startsWith('242') || account === '1300') {
      prepaidCount += 1;
    } else if (account.startsWith('211') || account.startsWith('213') || account === '1500' || account === '1600') {
      fixedAssetCount += 1;
    }
  }
  return {
    total: lines.length,
    fixedAssetCount,
    prepaidCount,
  };
}
