// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic commercial terms comparator for renewal and addendum envelopes.
// All monetary arithmetic uses Decimal from @ludy/l10n-vn; zero JS floating-point math for amounts.
import { Decimal } from '@ludy/l10n-vn';
import { isIsoDateString } from './sign-renewal-helpers.ts';

const MS_PER_DAY = 86_400_000;

interface RenewalCompareEnvelopeInput {
  id: string;
  title: string;
  relationshipKind?: string | null | undefined;
  status?: string | null | undefined;
}

interface RenewalCompareObligationItemInput {
  id?: string | null | undefined;
  title: string;
  dueDate?: string | null | undefined;
  status?: string | null | undefined;
}

interface RenewalCompareObligationInput {
  effectiveDate?: string | null | undefined;
  expiryDate?: string | null | undefined;
  renewalNoticeDays?: number | null | undefined;
  autoRenew?: boolean | null | undefined;
  contractValue?: string | null | undefined;
  currency?: string | null | undefined;
  obligations?: readonly RenewalCompareObligationItemInput[] | null | undefined;
}

interface RenewalCompareDepositInput {
  amountMode?: string | null | undefined;
  amount?: string | null | undefined;
  depositPercent?: number | null | undefined;
  currency?: string | null | undefined;
  dueDays?: number | null | undefined;
  snapshotBankCode?: string | null | undefined;
  snapshotBankName?: string | null | undefined;
  snapshotAccountNumber?: string | null | undefined;
  snapshotAccountHolder?: string | null | undefined;
}

interface RenewalCompareInstallmentInput {
  seq?: number | null | undefined;
  label: string;
  amount: string;
  currency?: string | null | undefined;
  dueDate?: string | null | undefined;
}

export interface RenewalCompareSnapshot {
  envelope: RenewalCompareEnvelopeInput;
  obligation?: RenewalCompareObligationInput | null | undefined;
  deposit?: RenewalCompareDepositInput | null | undefined;
  installments?: readonly RenewalCompareInstallmentInput[] | null | undefined;
}

type RenewalValueDirection =
  | 'increase'
  | 'decrease'
  | 'unchanged'
  | 'added'
  | 'removed'
  | 'currency_changed'
  | 'missing';

type RenewalCoverageContinuity = 'contiguous' | 'gap' | 'overlap' | 'unknown';

type RenewalComparisonAlertCode =
  | 'currency_changed'
  | 'coverage_gap'
  | 'coverage_overlap'
  | 'bank_account_changed'
  | 'value_increased'
  | 'value_decreased';

interface RenewalContractValueComparison {
  parentAmount: string | null;
  currentAmount: string | null;
  parentCurrency: string | null;
  currentCurrency: string | null;
  delta: string | null;
  percentChange: string | null;
  currencyChanged: boolean;
  direction: RenewalValueDirection;
  changed: boolean;
}

interface RenewalTermComparison {
  parentEffectiveDate: string | null;
  parentExpiryDate: string | null;
  currentEffectiveDate: string | null;
  currentExpiryDate: string | null;
  parentDurationDays: number | null;
  currentDurationDays: number | null;
  durationDeltaDays: number | null;
  continuity: RenewalCoverageContinuity;
  gapDays: number;
  overlapDays: number;
  changed: boolean;
}

interface RenewalRulesComparison {
  parentNoticeDays: number | null;
  currentNoticeDays: number | null;
  noticeDaysDelta: number | null;
  parentAutoRenew: boolean | null;
  currentAutoRenew: boolean | null;
  autoRenewChanged: boolean;
  changed: boolean;
}

interface RenewalDepositComparison {
  hasParent: boolean;
  hasCurrent: boolean;
  parentAmount: string | null;
  currentAmount: string | null;
  parentDepositPercent: number | null;
  currentDepositPercent: number | null;
  parentCurrency: string | null;
  currentCurrency: string | null;
  amountDelta: string | null;
  percentChange: string | null;
  currencyChanged: boolean;
  parentDueDays: number | null;
  currentDueDays: number | null;
  dueDaysDelta: number | null;
  parentBankLabel: string | null;
  currentBankLabel: string | null;
  bankAccountChanged: boolean;
  changed: boolean;
}

interface RenewalInstallmentComparison {
  omitted: boolean;
  parentCount: number;
  currentCount: number;
  countDelta: number;
  parentTotal: string | null;
  currentTotal: string | null;
  totalDelta: string | null;
  percentChange: string | null;
  parentCurrency: string;
  currentCurrency: string;
  parentMixedCurrency: boolean;
  currentMixedCurrency: boolean;
  mixedCurrency: boolean;
  currencyChanged: boolean;
  parentFirstDueDate: string | null;
  parentLastDueDate: string | null;
  currentFirstDueDate: string | null;
  currentLastDueDate: string | null;
  firstDueShiftDays: number | null;
  lastDueShiftDays: number | null;
  changed: boolean;
}

interface RenewalMilestoneDiffItem {
  title: string;
  parentDueDate: string | null;
  currentDueDate: string | null;
  deltaDays: number | null;
}

interface RenewalMilestonesComparison {
  added: RenewalMilestoneDiffItem[];
  removed: RenewalMilestoneDiffItem[];
  dateChanged: RenewalMilestoneDiffItem[];
  unchanged: RenewalMilestoneDiffItem[];
  changed: boolean;
}

export interface RenewalComparisonReport {
  parentTitle: string;
  currentTitle: string;
  relationshipKind: string | null;
  contractValue: RenewalContractValueComparison;
  term: RenewalTermComparison;
  renewalRules: RenewalRulesComparison;
  deposit: RenewalDepositComparison;
  installments: RenewalInstallmentComparison;
  milestones: RenewalMilestonesComparison;
  summary: {
    changedCount: number;
    alertCount: number;
    alerts: RenewalComparisonAlertCode[];
    hasAnyData: boolean;
  };
}

export interface RenewalChangeBriefLabels {
  heading: string;
  parentLabel: string;
  currentLabel: string;
  contractValueLabel: string;
  termLabel: string;
  renewalRulesLabel: string;
  depositLabel: string;
  installmentsLabel: string;
  milestonesLabel: string;
  alertsLabel: string;
  unchangedText: string;
  noDataText: string;
  contiguousText: string;
  gapText: (days: number) => string;
  overlapText: (days: number) => string;
  currencyChangedText: (from: string, to: string) => string;
  mixedCurrencyText: (currencies: string) => string;
  bankChangedText: string;
  autoRenewOn: string;
  autoRenewOff: string;
  noticeDaysUnit: string;
  daysUnit: string;
  installmentCountUnit: string;
  addedLabel: string;
  removedLabel: string;
  dateChangedLabel: string;
}

function parseDecimal(raw: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return null;
    return dec;
  } catch {
    return null;
  }
}

function normalizeCurrency(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  return trimmed ? trimmed : null;
}

function parseUtcMs(iso: string): number {
  const parts = iso.trim().split('-');
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

function diffDaysUtc(fromIso: string, toIso: string): number {
  return Math.round((parseUtcMs(toIso) - parseUtcMs(fromIso)) / MS_PER_DAY);
}

function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!isIsoDateString(raw)) return null;
  return raw.trim();
}

function formatSignedDecimal(dec: InstanceType<typeof Decimal>): string {
  if (dec.isZero()) return '0';
  const absFixed = dec.abs().toFixed();
  return dec.isPositive() ? `+${absFixed}` : `-${absFixed}`;
}

function formatPercentChange(
  parentDec: InstanceType<typeof Decimal>,
  deltaDec: InstanceType<typeof Decimal>,
): string | null {
  if (parentDec.isZero() || parentDec.isNegative()) return null;
  const pct = deltaDec.div(parentDec).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  if (pct.isZero()) return '0.0%';
  const absText = pct.abs().toFixed(1);
  return pct.isPositive() ? `+${absText}%` : `-${absText}%`;
}

export function formatCompareMoneyDisplay(
  value: string | null | undefined,
  currency: string | null | undefined = 'VND',
  options?: { signed?: boolean },
): string {
  const dec = parseDecimal(value);
  if (!dec) return '-';
  const cur = normalizeCurrency(currency) ?? 'VND';
  const sign = options?.signed
    ? dec.isPositive() && !dec.isZero()
      ? '+'
      : dec.isNegative()
        ? '-'
        : ''
    : dec.isNegative()
      ? '-'
      : '';
  const absDec = dec.abs();
  const hasFraction = !absDec.isInteger();
  const fixed = hasFraction ? absDec.toFixed() : absDec.toFixed(0);
  const [intPart, decPart] = fixed.split('.');
  const isVndLike = cur === 'VND' || cur === 'EUR';
  const groupSep = isVndLike ? '.' : ',';
  const decimalSep = isVndLike ? ',' : '.';
  const grouped = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const numberPart = decPart ? `${grouped}${decimalSep}${decPart}` : grouped;
  return `${sign}${numberPart} ${cur}`;
}

function normalizeBankIdentity(deposit: RenewalCompareDepositInput | null | undefined): {
  code: string;
  account: string;
  holder: string;
  hasAny: boolean;
  label: string | null;
} {
  if (!deposit) {
    return { code: '', account: '', holder: '', hasAny: false, label: null };
  }
  const code = (deposit.snapshotBankCode ?? '').trim().toUpperCase();
  const name = (deposit.snapshotBankName ?? '').trim();
  const rawAccount = (deposit.snapshotAccountNumber ?? '').trim();
  const account = rawAccount.replace(/[\s-]+/g, '').toUpperCase();
  const rawHolder = (deposit.snapshotAccountHolder ?? '').trim();
  const holder = rawHolder.replace(/\s+/g, ' ').toUpperCase();
  const hasAny = Boolean(code || account || holder);
  if (!hasAny) {
    return { code, account, holder, hasAny: false, label: null };
  }
  const parts: string[] = [];
  if (name || code) parts.push(name || code);
  if (rawAccount) parts.push(rawAccount);
  if (rawHolder) parts.push(rawHolder);
  return {
    code,
    account,
    holder,
    hasAny: true,
    label: parts.join(' | '),
  };
}

function compareContractValue(
  parentOb: RenewalCompareObligationInput | null | undefined,
  currentOb: RenewalCompareObligationInput | null | undefined,
): RenewalContractValueComparison {
  const parentDec = parseDecimal(parentOb?.contractValue);
  const currentDec = parseDecimal(currentOb?.contractValue);
  const parentAmount = parentDec ? parentDec.toFixed() : null;
  const currentAmount = currentDec ? currentDec.toFixed() : null;
  const parentCurrency = normalizeCurrency(parentOb?.currency);
  const currentCurrency = normalizeCurrency(currentOb?.currency);

  const currencyChanged = Boolean(
    parentCurrency &&
      currentCurrency &&
      parentCurrency !== currentCurrency &&
      (parentDec !== null || currentDec !== null),
  );

  if (currencyChanged) {
    return {
      parentAmount,
      currentAmount,
      parentCurrency,
      currentCurrency,
      delta: null,
      percentChange: null,
      currencyChanged: true,
      direction: 'currency_changed',
      changed: true,
    };
  }

  if (parentDec !== null && currentDec !== null) {
    const deltaDec = currentDec.minus(parentDec);
    const delta = formatSignedDecimal(deltaDec);
    const percentChange = formatPercentChange(parentDec, deltaDec);
    const direction: RenewalValueDirection = deltaDec.isZero()
      ? 'unchanged'
      : deltaDec.isPositive()
        ? 'increase'
        : 'decrease';
    return {
      parentAmount,
      currentAmount,
      parentCurrency,
      currentCurrency,
      delta,
      percentChange,
      currencyChanged: false,
      direction,
      changed: !deltaDec.isZero(),
    };
  }

  if (parentDec === null && currentDec !== null) {
    return {
      parentAmount: null,
      currentAmount,
      parentCurrency,
      currentCurrency,
      delta: null,
      percentChange: null,
      currencyChanged: false,
      direction: 'added',
      changed: true,
    };
  }

  if (parentDec !== null && currentDec === null) {
    return {
      parentAmount,
      currentAmount: null,
      parentCurrency,
      currentCurrency,
      delta: null,
      percentChange: null,
      currencyChanged: false,
      direction: 'removed',
      changed: true,
    };
  }

  return {
    parentAmount: null,
    currentAmount: null,
    parentCurrency,
    currentCurrency,
    delta: null,
    percentChange: null,
    currencyChanged: false,
    direction: 'missing',
    changed: false,
  };
}

function compareTerm(
  parentOb: RenewalCompareObligationInput | null | undefined,
  currentOb: RenewalCompareObligationInput | null | undefined,
): RenewalTermComparison {
  const parentEffectiveDate = normalizeIsoDate(parentOb?.effectiveDate);
  const parentExpiryDate = normalizeIsoDate(parentOb?.expiryDate);
  const currentEffectiveDate = normalizeIsoDate(currentOb?.effectiveDate);
  const currentExpiryDate = normalizeIsoDate(currentOb?.expiryDate);

  const parentDurationDays =
    parentEffectiveDate && parentExpiryDate
      ? Math.max(0, diffDaysUtc(parentEffectiveDate, parentExpiryDate))
      : null;
  const currentDurationDays =
    currentEffectiveDate && currentExpiryDate
      ? Math.max(0, diffDaysUtc(currentEffectiveDate, currentExpiryDate))
      : null;
  const durationDeltaDays =
    parentDurationDays !== null && currentDurationDays !== null
      ? currentDurationDays - parentDurationDays
      : null;

  let continuity: RenewalCoverageContinuity = 'unknown';
  let gapDays = 0;
  let overlapDays = 0;

  if (parentExpiryDate && currentEffectiveDate) {
    const diff = diffDaysUtc(parentExpiryDate, currentEffectiveDate);
    if (diff === 0 || diff === 1) {
      continuity = 'contiguous';
    } else if (diff > 1) {
      continuity = 'gap';
      gapDays = diff - 1;
    } else {
      continuity = 'overlap';
      overlapDays = Math.abs(diff);
    }
  }

  const hasAnyDate = Boolean(
    parentEffectiveDate || parentExpiryDate || currentEffectiveDate || currentExpiryDate,
  );
  const changed = Boolean(
    hasAnyDate &&
      (parentEffectiveDate !== currentEffectiveDate ||
        parentExpiryDate !== currentExpiryDate ||
        (durationDeltaDays !== null && durationDeltaDays !== 0) ||
        continuity === 'gap' ||
        continuity === 'overlap'),
  );

  return {
    parentEffectiveDate,
    parentExpiryDate,
    currentEffectiveDate,
    currentExpiryDate,
    parentDurationDays,
    currentDurationDays,
    durationDeltaDays,
    continuity,
    gapDays,
    overlapDays,
    changed,
  };
}

function compareRenewalRules(
  parentOb: RenewalCompareObligationInput | null | undefined,
  currentOb: RenewalCompareObligationInput | null | undefined,
): RenewalRulesComparison {
  const parentNoticeDays =
    typeof parentOb?.renewalNoticeDays === 'number' && Number.isFinite(parentOb.renewalNoticeDays)
      ? parentOb.renewalNoticeDays
      : null;
  const currentNoticeDays =
    typeof currentOb?.renewalNoticeDays === 'number' && Number.isFinite(currentOb.renewalNoticeDays)
      ? currentOb.renewalNoticeDays
      : null;
  const noticeDaysDelta =
    parentNoticeDays !== null && currentNoticeDays !== null
      ? currentNoticeDays - parentNoticeDays
      : null;

  const parentAutoRenew =
    typeof parentOb?.autoRenew === 'boolean' ? parentOb.autoRenew : null;
  const currentAutoRenew =
    typeof currentOb?.autoRenew === 'boolean' ? currentOb.autoRenew : null;
  const autoRenewChanged =
    parentAutoRenew !== null && currentAutoRenew !== null && parentAutoRenew !== currentAutoRenew;

  const noticeChanged =
    (parentNoticeDays !== null || currentNoticeDays !== null) &&
    parentNoticeDays !== currentNoticeDays;

  return {
    parentNoticeDays,
    currentNoticeDays,
    noticeDaysDelta,
    parentAutoRenew,
    currentAutoRenew,
    autoRenewChanged,
    changed: autoRenewChanged || noticeChanged,
  };
}

function compareDeposit(
  parentDep: RenewalCompareDepositInput | null | undefined,
  currentDep: RenewalCompareDepositInput | null | undefined,
): RenewalDepositComparison {
  const hasParent = Boolean(parentDep);
  const hasCurrent = Boolean(currentDep);

  const parentDec = parseDecimal(parentDep?.amount);
  const currentDec = parseDecimal(currentDep?.amount);
  const parentAmount = parentDec ? parentDec.toFixed() : null;
  const currentAmount = currentDec ? currentDec.toFixed() : null;
  const parentDepositPercent =
    typeof parentDep?.depositPercent === 'number' ? parentDep.depositPercent : null;
  const currentDepositPercent =
    typeof currentDep?.depositPercent === 'number' ? currentDep.depositPercent : null;

  const parentCurrency = normalizeCurrency(parentDep?.currency);
  const currentCurrency = normalizeCurrency(currentDep?.currency);
  const currencyChanged = Boolean(
    parentCurrency &&
      currentCurrency &&
      parentCurrency !== currentCurrency &&
      (parentDec !== null || currentDec !== null),
  );

  let amountDelta: string | null = null;
  let percentChange: string | null = null;
  if (!currencyChanged && parentDec !== null && currentDec !== null) {
    const deltaDec = currentDec.minus(parentDec);
    amountDelta = formatSignedDecimal(deltaDec);
    percentChange = formatPercentChange(parentDec, deltaDec);
  }

  const parentDueDays =
    typeof parentDep?.dueDays === 'number' && Number.isFinite(parentDep.dueDays)
      ? parentDep.dueDays
      : null;
  const currentDueDays =
    typeof currentDep?.dueDays === 'number' && Number.isFinite(currentDep.dueDays)
      ? currentDep.dueDays
      : null;
  const dueDaysDelta =
    parentDueDays !== null && currentDueDays !== null ? currentDueDays - parentDueDays : null;

  const parentBank = normalizeBankIdentity(parentDep);
  const currentBank = normalizeBankIdentity(currentDep);
  const bankAccountChanged = Boolean(
    parentBank.hasAny &&
      currentBank.hasAny &&
      (parentBank.code !== currentBank.code ||
        parentBank.account !== currentBank.account ||
        parentBank.holder !== currentBank.holder),
  );

  const changed = Boolean(
    (hasParent || hasCurrent) &&
      (hasParent !== hasCurrent ||
        currencyChanged ||
        bankAccountChanged ||
        parentAmount !== currentAmount ||
        parentDepositPercent !== currentDepositPercent ||
        parentDueDays !== currentDueDays),
  );

  return {
    hasParent,
    hasCurrent,
    parentAmount,
    currentAmount,
    parentDepositPercent,
    currentDepositPercent,
    parentCurrency,
    currentCurrency,
    amountDelta,
    percentChange,
    currencyChanged,
    parentDueDays,
    currentDueDays,
    dueDaysDelta,
    parentBankLabel: parentBank.label,
    currentBankLabel: currentBank.label,
    bankAccountChanged,
    changed,
  };
}

function summarizeInstallments(items: readonly RenewalCompareInstallmentInput[]): {
  count: number;
  totalDec: InstanceType<typeof Decimal> | null;
  currency: string;
  mixedCurrency: boolean;
  firstDueDate: string | null;
  lastDueDate: string | null;
} {
  let runningTotal = new Decimal(0);
  const currencies = new Set<string>();
  const validDates: string[] = [];

  for (const item of items) {
    const dec = parseDecimal(item.amount);
    if (dec) {
      runningTotal = runningTotal.plus(dec);
    }
    const itemCur = normalizeCurrency(item.currency) ?? 'VND';
    currencies.add(itemCur);
    const due = normalizeIsoDate(item.dueDate);
    if (due) validDates.push(due);
  }

  validDates.sort();
  const mixedCurrency = currencies.size > 1;
  const currencyList = Array.from(currencies).sort();
  const currency =
    currencyList.length === 0
      ? 'VND'
      : currencyList.length === 1
        ? currencyList[0]!
        : currencyList.join('/');

  return {
    count: items.length,
    totalDec: mixedCurrency ? null : runningTotal,
    currency,
    mixedCurrency,
    firstDueDate: validDates[0] ?? null,
    lastDueDate: validDates.length > 0 ? validDates[validDates.length - 1]! : null,
  };
}

function compareInstallments(
  parentItems: readonly RenewalCompareInstallmentInput[] | null | undefined,
  currentItems: readonly RenewalCompareInstallmentInput[] | null | undefined,
  omitted = false,
): RenewalInstallmentComparison {
  if (omitted) {
    return {
      omitted: true,
      parentCount: 0,
      currentCount: 0,
      countDelta: 0,
      parentTotal: '0',
      currentTotal: '0',
      totalDelta: null,
      percentChange: null,
      parentCurrency: 'VND',
      currentCurrency: 'VND',
      parentMixedCurrency: false,
      currentMixedCurrency: false,
      mixedCurrency: false,
      currencyChanged: false,
      parentFirstDueDate: null,
      parentLastDueDate: null,
      currentFirstDueDate: null,
      currentLastDueDate: null,
      firstDueShiftDays: null,
      lastDueShiftDays: null,
      changed: false,
    };
  }

  const pList = parentItems ?? [];
  const cList = currentItems ?? [];
  const parentStats = summarizeInstallments(pList);
  const currentStats = summarizeInstallments(cList);
  const hasAny = parentStats.count > 0 || currentStats.count > 0;
  const mixedCurrency = parentStats.mixedCurrency || currentStats.mixedCurrency;
  const currencyChanged = Boolean(
    mixedCurrency ||
      (parentStats.count > 0 &&
        currentStats.count > 0 &&
        parentStats.currency !== currentStats.currency),
  );

  let totalDelta: string | null = null;
  let percentChange: string | null = null;
  if (
    hasAny &&
    !currencyChanged &&
    parentStats.totalDec !== null &&
    currentStats.totalDec !== null
  ) {
    const deltaDec = currentStats.totalDec.minus(parentStats.totalDec);
    totalDelta = formatSignedDecimal(deltaDec);
    if (parentStats.count > 0 && currentStats.count > 0) {
      percentChange = formatPercentChange(parentStats.totalDec, deltaDec);
    }
  }

  const firstDueShiftDays =
    parentStats.firstDueDate && currentStats.firstDueDate
      ? diffDaysUtc(parentStats.firstDueDate, currentStats.firstDueDate)
      : null;
  const lastDueShiftDays =
    parentStats.lastDueDate && currentStats.lastDueDate
      ? diffDaysUtc(parentStats.lastDueDate, currentStats.lastDueDate)
      : null;

  const totalsDiffer =
    parentStats.totalDec === null ||
    currentStats.totalDec === null ||
    !parentStats.totalDec.equals(currentStats.totalDec);

  const changed = Boolean(
    hasAny &&
      (parentStats.count !== currentStats.count ||
        currencyChanged ||
        totalsDiffer ||
        parentStats.firstDueDate !== currentStats.firstDueDate ||
        parentStats.lastDueDate !== currentStats.lastDueDate),
  );

  return {
    omitted: false,
    parentCount: parentStats.count,
    currentCount: currentStats.count,
    countDelta: currentStats.count - parentStats.count,
    parentTotal: parentStats.totalDec ? parentStats.totalDec.toFixed() : null,
    currentTotal: currentStats.totalDec ? currentStats.totalDec.toFixed() : null,
    totalDelta,
    percentChange,
    parentCurrency: parentStats.currency,
    currentCurrency: currentStats.currency,
    parentMixedCurrency: parentStats.mixedCurrency,
    currentMixedCurrency: currentStats.mixedCurrency,
    mixedCurrency,
    currencyChanged,
    parentFirstDueDate: parentStats.firstDueDate,
    parentLastDueDate: parentStats.lastDueDate,
    currentFirstDueDate: currentStats.firstDueDate,
    currentLastDueDate: currentStats.lastDueDate,
    firstDueShiftDays,
    lastDueShiftDays,
    changed,
  };
}

function normalizeMilestoneKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

function compareMilestones(
  parentOb: RenewalCompareObligationInput | null | undefined,
  currentOb: RenewalCompareObligationInput | null | undefined,
): RenewalMilestonesComparison {
  const parentItems = parentOb?.obligations ?? [];
  const currentItems = currentOb?.obligations ?? [];

  const parentQueues = new Map<string, RenewalCompareObligationItemInput[]>();
  for (const item of parentItems) {
    const key = normalizeMilestoneKey(item.title);
    if (!key) continue;
    const queue = parentQueues.get(key) ?? [];
    queue.push(item);
    parentQueues.set(key, queue);
  }

  const added: RenewalMilestoneDiffItem[] = [];
  const removed: RenewalMilestoneDiffItem[] = [];
  const dateChanged: RenewalMilestoneDiffItem[] = [];
  const unchanged: RenewalMilestoneDiffItem[] = [];

  for (const item of currentItems) {
    const key = normalizeMilestoneKey(item.title);
    if (!key) continue;
    const queue = parentQueues.get(key);
    const currentDue = normalizeIsoDate(item.dueDate);
    if (queue && queue.length > 0) {
      const matched = queue.shift()!;
      const parentDue = normalizeIsoDate(matched.dueDate);
      if (parentDue === currentDue) {
        unchanged.push({
          title: item.title.trim(),
          parentDueDate: parentDue,
          currentDueDate: currentDue,
          deltaDays: parentDue && currentDue ? 0 : null,
        });
      } else {
        dateChanged.push({
          title: item.title.trim(),
          parentDueDate: parentDue,
          currentDueDate: currentDue,
          deltaDays: parentDue && currentDue ? diffDaysUtc(parentDue, currentDue) : null,
        });
      }
    } else {
      added.push({
        title: item.title.trim(),
        parentDueDate: null,
        currentDueDate: currentDue,
        deltaDays: null,
      });
    }
  }

  for (const queue of parentQueues.values()) {
    for (const leftover of queue) {
      removed.push({
        title: leftover.title.trim(),
        parentDueDate: normalizeIsoDate(leftover.dueDate),
        currentDueDate: null,
        deltaDays: null,
      });
    }
  }

  return {
    added,
    removed,
    dateChanged,
    unchanged,
    changed: added.length > 0 || removed.length > 0 || dateChanged.length > 0,
  };
}

export function compareRenewalCommercialTerms(
  parent: RenewalCompareSnapshot,
  current: RenewalCompareSnapshot,
  options?: { omitInstallments?: boolean },
): RenewalComparisonReport {
  const contractValue = compareContractValue(parent.obligation, current.obligation);
  const term = compareTerm(parent.obligation, current.obligation);
  const renewalRules = compareRenewalRules(parent.obligation, current.obligation);
  const deposit = compareDeposit(parent.deposit, current.deposit);
  const installments = compareInstallments(
    parent.installments,
    current.installments,
    Boolean(options?.omitInstallments),
  );
  const milestones = compareMilestones(parent.obligation, current.obligation);

  const changedSections = [
    contractValue.changed,
    term.changed,
    renewalRules.changed,
    deposit.changed,
    installments.changed,
    milestones.changed,
  ];
  const changedCount = changedSections.filter(Boolean).length;

  const alerts: RenewalComparisonAlertCode[] = [];
  if (contractValue.currencyChanged || deposit.currencyChanged || installments.currencyChanged) {
    alerts.push('currency_changed');
  }
  if (term.continuity === 'gap') {
    alerts.push('coverage_gap');
  } else if (term.continuity === 'overlap') {
    alerts.push('coverage_overlap');
  }
  if (deposit.bankAccountChanged) {
    alerts.push('bank_account_changed');
  }
  if (contractValue.direction === 'increase') {
    alerts.push('value_increased');
  } else if (contractValue.direction === 'decrease') {
    alerts.push('value_decreased');
  }

  const hasAnyData = Boolean(
    contractValue.parentAmount !== null ||
      contractValue.currentAmount !== null ||
      term.parentEffectiveDate !== null ||
      term.parentExpiryDate !== null ||
      term.currentEffectiveDate !== null ||
      term.currentExpiryDate !== null ||
      renewalRules.parentNoticeDays !== null ||
      renewalRules.currentNoticeDays !== null ||
      renewalRules.parentAutoRenew !== null ||
      renewalRules.currentAutoRenew !== null ||
      deposit.hasParent ||
      deposit.hasCurrent ||
      installments.parentCount > 0 ||
      installments.currentCount > 0 ||
      milestones.added.length > 0 ||
      milestones.removed.length > 0 ||
      milestones.dateChanged.length > 0 ||
      milestones.unchanged.length > 0,
  );

  return {
    parentTitle: parent.envelope.title,
    currentTitle: current.envelope.title,
    relationshipKind: current.envelope.relationshipKind ?? null,
    contractValue,
    term,
    renewalRules,
    deposit,
    installments,
    milestones,
    summary: {
      changedCount,
      alertCount: alerts.length,
      alerts,
      hasAnyData,
    },
  };
}

function defaultBriefLabels(locale: 'vi' | 'en'): RenewalChangeBriefLabels {
  if (locale === 'en') {
    return {
      heading: 'Commercial terms comparison',
      parentLabel: 'Parent contract',
      currentLabel: 'Current document',
      contractValueLabel: 'Contract value',
      termLabel: 'Term & coverage',
      renewalRulesLabel: 'Renewal & notice',
      depositLabel: 'Deposit',
      installmentsLabel: 'Installments',
      milestonesLabel: 'Obligation milestones',
      alertsLabel: 'Key alerts',
      unchangedText: 'Unchanged',
      noDataText: 'No structured commercial terms recorded yet.',
      contiguousText: 'Contiguous coverage',
      gapText: (days) => `Coverage gap: ${days}d`,
      overlapText: (days) => `Coverage overlap: ${days}d`,
      currencyChangedText: (from, to) => `Currency changed (${from} -> ${to})`,
      mixedCurrencyText: (currencies) => `Mixed currencies (${currencies})`,
      bankChangedText: 'Deposit bank account changed',
      autoRenewOn: 'Auto-renew on',
      autoRenewOff: 'Auto-renew off',
      noticeDaysUnit: 'd notice',
      daysUnit: 'd',
      installmentCountUnit: 'installments',
      addedLabel: 'added',
      removedLabel: 'removed',
      dateChangedLabel: 'date changed',
    };
  }
  return {
    heading: 'So sánh điều khoản thương mại',
    parentLabel: 'Hợp đồng gốc',
    currentLabel: 'Văn bản hiện tại',
    contractValueLabel: 'Giá trị hợp đồng',
    termLabel: 'Thời hạn hiệu lực',
    renewalRulesLabel: 'Quy tắc gia hạn & báo trước',
    depositLabel: 'Tiền đặt cọc',
    installmentsLabel: 'Lịch thanh toán',
    milestonesLabel: 'Mốc nghĩa vụ',
    alertsLabel: 'Cảnh báo cần lưu ý',
    unchangedText: 'Không đổi',
    noDataText: 'Chưa có dữ liệu điều khoản thương mại để so sánh.',
    contiguousText: 'Nối tiếp liên tục',
    gapText: (days) => `Hở hiệu lực ${days} ngày`,
    overlapText: (days) => `Chồng lấn ${days} ngày`,
    currencyChangedText: (from, to) => `Đổi loại tiền (${from} -> ${to})`,
    mixedCurrencyText: (currencies) => `Nhiều loại tiền (${currencies})`,
    bankChangedText: 'Thay đổi tài khoản ngân hàng nhận cọc',
    autoRenewOn: 'Tự động gia hạn: Bật',
    autoRenewOff: 'Tự động gia hạn: Tắt',
    noticeDaysUnit: 'ngày báo trước',
    daysUnit: 'ngày',
    installmentCountUnit: 'đợt',
    addedLabel: 'thêm mới',
    removedLabel: 'bỏ bớt',
    dateChangedLabel: 'đổi hạn',
  };
}

function formatDateRange(start: string | null, end: string | null): string {
  if (start && end) return `${start} -> ${end}`;
  if (start) return start;
  if (end) return end;
  return '-';
}

export function formatRenewalChangeBrief(
  report: RenewalComparisonReport,
  locale: 'vi' | 'en',
  labels?: Partial<RenewalChangeBriefLabels>,
): string {
  const L: RenewalChangeBriefLabels = { ...defaultBriefLabels(locale), ...labels };
  const lines: string[] = [
    `${L.heading}`,
    `- ${L.parentLabel}: ${report.parentTitle}`,
    `- ${L.currentLabel}: ${report.currentTitle}`,
  ];

  if (!report.summary.hasAnyData) {
    lines.push(`- ${L.noDataText}`);
    return lines.join('\n');
  }

  // 1. Contract value
  const cv = report.contractValue;
  if (cv.parentAmount !== null || cv.currentAmount !== null) {
    const oldVal = cv.parentAmount
      ? formatCompareMoneyDisplay(cv.parentAmount, cv.parentCurrency)
      : '-';
    const newVal = cv.currentAmount
      ? formatCompareMoneyDisplay(cv.currentAmount, cv.currentCurrency)
      : '-';
    let suffix = '';
    if (cv.currencyChanged && cv.parentCurrency && cv.currentCurrency) {
      suffix = ` [${L.currencyChangedText(cv.parentCurrency, cv.currentCurrency)}]`;
    } else if (cv.delta && cv.changed) {
      const deltaFmt = formatCompareMoneyDisplay(cv.delta, cv.currentCurrency ?? cv.parentCurrency, {
        signed: true,
      });
      suffix = cv.percentChange ? ` (${deltaFmt}, ${cv.percentChange})` : ` (${deltaFmt})`;
    } else if (!cv.changed) {
      suffix = ` (${L.unchangedText})`;
    }
    lines.push(`- ${L.contractValueLabel}: ${oldVal} -> ${newVal}${suffix}`);
  }

  // 2. Term & continuity
  const tm = report.term;
  if (
    tm.parentEffectiveDate ||
    tm.parentExpiryDate ||
    tm.currentEffectiveDate ||
    tm.currentExpiryDate
  ) {
    const oldRange = formatDateRange(tm.parentEffectiveDate, tm.parentExpiryDate);
    const newRange = formatDateRange(tm.currentEffectiveDate, tm.currentExpiryDate);
    const continuityNote =
      tm.continuity === 'gap'
        ? ` [${L.gapText(tm.gapDays)}]`
        : tm.continuity === 'overlap'
          ? ` [${L.overlapText(tm.overlapDays)}]`
          : tm.continuity === 'contiguous'
            ? ` [${L.contiguousText}]`
            : '';
    lines.push(`- ${L.termLabel}: ${oldRange} -> ${newRange}${continuityNote}`);
  }

  // 3. Renewal & notice rules
  const rr = report.renewalRules;
  if (
    rr.parentNoticeDays !== null ||
    rr.currentNoticeDays !== null ||
    rr.parentAutoRenew !== null ||
    rr.currentAutoRenew !== null
  ) {
    const parts: string[] = [];
    if (rr.parentNoticeDays !== null || rr.currentNoticeDays !== null) {
      const oldNotice =
        rr.parentNoticeDays !== null ? `${rr.parentNoticeDays} ${L.noticeDaysUnit}` : '-';
      const newNotice =
        rr.currentNoticeDays !== null ? `${rr.currentNoticeDays} ${L.noticeDaysUnit}` : '-';
      parts.push(`${oldNotice} -> ${newNotice}`);
    }
    if (rr.parentAutoRenew !== null || rr.currentAutoRenew !== null) {
      const oldAuto =
        rr.parentAutoRenew === null
          ? '-'
          : rr.parentAutoRenew
            ? L.autoRenewOn
            : L.autoRenewOff;
      const newAuto =
        rr.currentAutoRenew === null
          ? '-'
          : rr.currentAutoRenew
            ? L.autoRenewOn
            : L.autoRenewOff;
      parts.push(`${oldAuto} -> ${newAuto}`);
    }
    lines.push(`- ${L.renewalRulesLabel}: ${parts.join(' | ')}`);
  }

  // 4. Deposit
  const dep = report.deposit;
  if (dep.hasParent || dep.hasCurrent) {
    const oldAmt = dep.parentAmount
      ? formatCompareMoneyDisplay(dep.parentAmount, dep.parentCurrency)
      : dep.parentDepositPercent !== null
        ? `${dep.parentDepositPercent}%`
        : '-';
    const newAmt = dep.currentAmount
      ? formatCompareMoneyDisplay(dep.currentAmount, dep.currentCurrency)
      : dep.currentDepositPercent !== null
        ? `${dep.currentDepositPercent}%`
        : '-';
    const depNotes: string[] = [];
    if (dep.currencyChanged && dep.parentCurrency && dep.currentCurrency) {
      depNotes.push(L.currencyChangedText(dep.parentCurrency, dep.currentCurrency));
    } else if (dep.amountDelta && dep.amountDelta !== '0') {
      const dFmt = formatCompareMoneyDisplay(dep.amountDelta, dep.currentCurrency ?? dep.parentCurrency, {
        signed: true,
      });
      depNotes.push(dep.percentChange ? `${dFmt}, ${dep.percentChange}` : dFmt);
    }
    if (dep.dueDaysDelta !== null && dep.dueDaysDelta !== 0) {
      const sign = dep.dueDaysDelta > 0 ? '+' : '';
      depNotes.push(`${sign}${dep.dueDaysDelta} ${L.daysUnit}`);
    }
    if (dep.bankAccountChanged) {
      depNotes.push(L.bankChangedText);
    }
    const suffix = depNotes.length > 0 ? ` [${depNotes.join('; ')}]` : '';
    lines.push(`- ${L.depositLabel}: ${oldAmt} -> ${newAmt}${suffix}`);
  }

  // 5. Installments
  const inst = report.installments;
  if (!inst.omitted && (inst.parentCount > 0 || inst.currentCount > 0)) {
    const oldInstSummary = inst.parentMixedCurrency
      ? inst.parentCurrency
      : formatCompareMoneyDisplay(inst.parentTotal, inst.parentCurrency);
    const newInstSummary = inst.currentMixedCurrency
      ? inst.currentCurrency
      : formatCompareMoneyDisplay(inst.currentTotal, inst.currentCurrency);
    const oldInst = `${inst.parentCount} ${L.installmentCountUnit} (${oldInstSummary})`;
    const newInst = `${inst.currentCount} ${L.installmentCountUnit} (${newInstSummary})`;
    const deltaCurrency = inst.currentCount > 0 ? inst.currentCurrency : inst.parentCurrency;
    let suffix = '';
    if (inst.mixedCurrency) {
      const mixedCurrencies = Array.from(
        new Set([
          ...(inst.parentMixedCurrency ? [inst.parentCurrency] : []),
          ...(inst.currentMixedCurrency ? [inst.currentCurrency] : []),
        ]),
      ).join(', ');
      suffix = ` [${L.mixedCurrencyText(mixedCurrencies)}]`;
    } else if (inst.currencyChanged) {
      suffix = ` [${L.currencyChangedText(inst.parentCurrency, inst.currentCurrency)}]`;
    } else if (inst.totalDelta && inst.totalDelta !== '0') {
      suffix = ` (${formatCompareMoneyDisplay(inst.totalDelta, deltaCurrency, { signed: true })})`;
    }
    lines.push(`- ${L.installmentsLabel}: ${oldInst} -> ${newInst}${suffix}`);
  }

  // 6. Milestones
  const ms = report.milestones;
  if (
    ms.added.length > 0 ||
    ms.removed.length > 0 ||
    ms.dateChanged.length > 0 ||
    ms.unchanged.length > 0
  ) {
    if (!ms.changed) {
      lines.push(`- ${L.milestonesLabel}: ${L.unchangedText} (${ms.unchanged.length})`);
    } else {
      const parts: string[] = [];
      if (ms.added.length > 0) parts.push(`+${ms.added.length} ${L.addedLabel}`);
      if (ms.removed.length > 0) parts.push(`-${ms.removed.length} ${L.removedLabel}`);
      if (ms.dateChanged.length > 0) parts.push(`${ms.dateChanged.length} ${L.dateChangedLabel}`);
      lines.push(`- ${L.milestonesLabel}: ${parts.join(', ')}`);
    }
  }

  // Alerts footer line
  if (report.summary.alerts.length > 0) {
    const alertTexts: string[] = [];
    for (const code of report.summary.alerts) {
      if (code === 'currency_changed') {
        const currencyAlerts: string[] = [];
        if (cv.currencyChanged && cv.parentCurrency && cv.currentCurrency) {
          currencyAlerts.push(
            `${L.contractValueLabel}: ${L.currencyChangedText(cv.parentCurrency, cv.currentCurrency)}`,
          );
        }
        if (dep.currencyChanged && dep.parentCurrency && dep.currentCurrency) {
          currencyAlerts.push(
            `${L.depositLabel}: ${L.currencyChangedText(dep.parentCurrency, dep.currentCurrency)}`,
          );
        }
        if (!inst.omitted && inst.currencyChanged) {
          if (inst.mixedCurrency) {
            const mixedCurrencies = Array.from(
              new Set([
                ...(inst.parentMixedCurrency ? [inst.parentCurrency] : []),
                ...(inst.currentMixedCurrency ? [inst.currentCurrency] : []),
              ]),
            ).join(', ');
            currencyAlerts.push(`${L.installmentsLabel}: ${L.mixedCurrencyText(mixedCurrencies)}`);
          } else {
            currencyAlerts.push(
              `${L.installmentsLabel}: ${L.currencyChangedText(inst.parentCurrency, inst.currentCurrency)}`,
            );
          }
        }
        alertTexts.push(...currencyAlerts);
      } else if (code === 'coverage_gap') {
        alertTexts.push(L.gapText(tm.gapDays));
      } else if (code === 'coverage_overlap') {
        alertTexts.push(L.overlapText(tm.overlapDays));
      } else if (code === 'bank_account_changed') {
        alertTexts.push(L.bankChangedText);
      } else if (code === 'value_increased' || code === 'value_decreased') {
        if (cv.delta) {
          const dFmt = formatCompareMoneyDisplay(cv.delta, cv.currentCurrency ?? cv.parentCurrency, {
            signed: true,
          });
          alertTexts.push(cv.percentChange ? `${L.contractValueLabel}: ${dFmt} (${cv.percentChange})` : `${L.contractValueLabel}: ${dFmt}`);
        }
      }
    }
    if (alertTexts.length > 0) {
      lines.push(`${L.alertsLabel}: ${alertTexts.join(' | ')}`);
    }
  }

  return lines.join('\n');
}
