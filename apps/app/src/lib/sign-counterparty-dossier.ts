// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 16 Package BF / Slice 69 (#8285): Pure deterministic counterparty contract dossier engine.
// Aggregates SignCounterpartyGroup[] with optional VietQR installment portfolio, radar deposits,
// and renewal obligations; computes currency-separated Decimal rollups (honest signed credits),
// filter/sort helpers, formula-safe UTF-8 CSV export, printable 1-page HTML dossier, and 3-line
// AI-off counterparty status briefs.
import type {
  SignCounterpartyChain,
  SignCounterpartyGroup,
  SignCounterpartyLineageNode,
  SignInstallmentPortfolioItem,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

type DecimalValue = InstanceType<typeof Decimal>;

export type DossierLocale = 'vi' | 'en';
export type CounterpartyDossierFilter = 'all' | 'expiring' | 'overdue_payment';
export type CounterpartyDossierSort = 'activity' | 'expiring_soon' | 'overdue_exposure';
export type CounterpartyReceivableStatus = 'overdue' | 'due_soon' | 'pending' | 'paid' | 'waived';

export interface CounterpartyCurrencyTotal {
  readonly currency: string;
  readonly total: string;
  readonly decimal: DecimalValue;
  readonly count: number;
}

export interface CounterpartyReceivableItem {
  readonly id: string;
  readonly kind: 'installment' | 'deposit';
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly label: string;
  readonly amount: string;
  readonly currency: string;
  readonly dueDate: string | null;
  readonly status: CounterpartyReceivableStatus;
  readonly daysOverdue: number;
  readonly paymentCode: string;
  readonly reminderCount: number;
}

export interface CounterpartyDossierContractRow {
  readonly chainRootId: string;
  readonly node: SignCounterpartyLineageNode;
  readonly isLatestTerms: boolean;
  readonly isExpiringSoon: boolean;
  readonly isExpired: boolean;
  readonly daysUntilExpiry: number | null;
  readonly pendingObligationCount: number;
  readonly overdueObligationCount: number;
}

export interface CounterpartyDossierRecord {
  readonly counterpartyKey: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly group: SignCounterpartyGroup;
  readonly latestActivityAt: string;
  readonly totalContracts: number;
  readonly activeCount: number;
  readonly completedCount: number;
  readonly expiringCount: number;
  readonly expiredCount: number;
  readonly nearestExpiryDate: string | null;
  readonly nearestDaysUntilExpiry: number | null;
  readonly contractValuesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly outstandingReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly overdueReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly paidReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly overdueItemCount: number;
  readonly maxDaysOverdue: number;
  readonly pendingObligationCount: number;
  readonly overdueObligationCount: number;
  readonly contracts: readonly CounterpartyDossierContractRow[];
  readonly receivables: readonly CounterpartyReceivableItem[];
}

export interface CounterpartyPortfolioSummary {
  readonly totalCounterparties: number;
  readonly expiringCounterparties: number;
  readonly overduePaymentCounterparties: number;
  readonly totalContracts: number;
  readonly contractValuesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly outstandingReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly overdueReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
}

export interface BuildCounterpartyDossiersInput {
  readonly groups: readonly SignCounterpartyGroup[];
  readonly installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  readonly deposits?: readonly SignRadarDepositItem[] | null | undefined;
  readonly renewalItems?: readonly SignObligationRenewalListItem[] | null | undefined;
  readonly todayYmd?: string | null | undefined;
}

export interface CounterpartyDossierPrintInput {
  readonly dossier: CounterpartyDossierRecord;
  readonly orgLabel: string;
  readonly locale: DossierLocale;
  readonly generatedAtIso?: string | undefined;
  readonly briefLines?: readonly string[] | undefined;
  readonly briefSource?: 'deterministic' | 'ai' | undefined;
}

export const DOSSIER_CSV_UTF8_BOM = '\uFEFF';

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;
const MS_PER_DAY = 86_400_000;
const EXPIRING_SOON_DAYS = 30;
const RECEIVABLE_DUE_SOON_DAYS = 7;

const RECEIVABLE_STATUS_SEVERITY: Readonly<Record<CounterpartyReceivableStatus, number>> = {
  overdue: 4,
  due_soon: 3,
  pending: 2,
  paid: 1,
  waived: 0,
};

export function getTodayYmdUtc(now: Date = new Date()): string {
  const y = String(now.getUTCFullYear()).padStart(4, '0');
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseYmdUtcMs(ymd: string | null | undefined): number | null {
  if (!ymd) return null;
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

export function diffDossierYmdDays(targetYmd: string | null | undefined, todayYmd: string): number | null {
  const targetMs = parseYmdUtcMs(targetYmd);
  const todayMs = parseYmdUtcMs(todayYmd);
  if (targetMs === null || todayMs === null) return null;
  return Math.round((targetMs - todayMs) / MS_PER_DAY);
}

function addDaysToYmd(todayYmd: string, deltaDays: number): string | null {
  const todayMs = parseYmdUtcMs(todayYmd);
  if (todayMs === null) return null;
  const target = new Date(todayMs + Math.trunc(deltaDays) * MS_PER_DAY);
  const y = String(target.getUTCFullYear()).padStart(4, '0');
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatDossierDateDisplay(ymd: string | null | undefined): string {
  if (!ymd) return '-';
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return ymd.trim() || '-';
  const [, year, month, day] = match;
  if (!year || !month || !day) return ymd.trim() || '-';
  return `${day}/${month}/${year}`;
}

function normalizeCurrency(raw: string | null | undefined): string {
  const cleaned = raw?.trim().toUpperCase();
  return cleaned && cleaned.length > 0 ? cleaned : 'VND';
}

function normalizeLookupKey(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

function parseDecimalSafe(raw: string | null | undefined): DecimalValue | null {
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

function canonicalAmountString(dec: DecimalValue, currency: string): string {
  if (currency === 'VND' && dec.isInteger()) {
    return dec.toFixed(0);
  }
  if (currency !== 'VND' && dec.decimalPlaces() <= 2) {
    return dec.toFixed(2);
  }
  return dec.toFixed();
}

export function formatDossierMoney(
  rawAmount: string | DecimalValue | null | undefined,
  currency: string | null | undefined,
  locale: DossierLocale,
): string {
  const normCurrency = normalizeCurrency(currency);
  if (rawAmount === null || rawAmount === undefined) return `- ${normCurrency}`;
  const dec = typeof rawAmount === 'string' ? parseDecimalSafe(rawAmount) : rawAmount;
  if (!dec) {
    return `${String(rawAmount)} ${normCurrency}`;
  }
  const fixed = canonicalAmountString(dec, normCurrency);
  const sign = fixed.startsWith('-') ? '-' : '';
  const unsigned = sign ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const groupSep = locale === 'en' ? ',' : '.';
  const decSep = locale === 'en' ? '.' : ',';
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const formatted =
    fracPart !== undefined ? `${sign}${groupedInt}${decSep}${fracPart}` : `${sign}${groupedInt}`;
  return `${formatted} ${normCurrency}`;
}

export function formatCurrencyTotalsInline(
  totals: readonly CounterpartyCurrencyTotal[],
  locale: DossierLocale,
  separator: string = ' | ',
): string {
  if (totals.length === 0) return '-';
  return totals
    .map((entry) => formatDossierMoney(entry.decimal, entry.currency, locale))
    .join(separator);
}

function sortCurrencyTotals(
  map: Map<string, { sum: DecimalValue; count: number }>,
): CounterpartyCurrencyTotal[] {
  return Array.from(map.entries())
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === 'VND') return -1;
      if (b === 'VND') return 1;
      return a.localeCompare(b);
    })
    .map(([currency, entry]) => ({
      currency,
      decimal: entry.sum,
      total: canonicalAmountString(entry.sum, currency),
      count: entry.count,
    }));
}

function accumulateCurrencyAmount(
  map: Map<string, { sum: DecimalValue; count: number }>,
  rawAmount: string | null | undefined,
  rawCurrency: string | null | undefined,
): void {
  const dec = parseDecimalSafe(rawAmount);
  if (!dec) return;
  const currency = normalizeCurrency(rawCurrency);
  const existing = map.get(currency);
  if (existing) {
    existing.sum = existing.sum.plus(dec);
    existing.count += 1;
  } else {
    map.set(currency, { sum: dec, count: 1 });
  }
}

function sumCurrencyTotalGroups(
  groups: ReadonlyArray<readonly CounterpartyCurrencyTotal[]>,
): CounterpartyCurrencyTotal[] {
  const map = new Map<string, { sum: DecimalValue; count: number }>();
  for (const list of groups) {
    for (const entry of list) {
      const existing = map.get(entry.currency);
      if (existing) {
        existing.sum = existing.sum.plus(entry.decimal);
        existing.count += entry.count;
      } else {
        map.set(entry.currency, { sum: entry.decimal, count: entry.count });
      }
    }
  }
  return sortCurrencyTotals(map);
}

function buildUniqueLookup(entries: ReadonlyArray<readonly [string, string]>): Map<string, string> {
  const result = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [key, groupKey] of entries) {
    if (!key) continue;
    const prev = result.get(key);
    if (prev && prev !== groupKey) {
      ambiguous.add(key);
    } else {
      result.set(key, groupKey);
    }
  }
  for (const key of ambiguous) {
    result.delete(key);
  }
  return result;
}

function classifyInstallmentStatus(
  inst: SignInstallmentPortfolioItem,
  todayYmd: string,
): { status: CounterpartyReceivableStatus; daysOverdue: number } {
  if (inst.status === 'paid' || inst.bucket === 'paid') {
    return { status: 'paid', daysOverdue: 0 };
  }
  if (inst.status === 'waived' || inst.bucket === 'waived') {
    return { status: 'waived', daysOverdue: 0 };
  }
  const daysDiff = diffDossierYmdDays(inst.dueDate, todayYmd);
  if (daysDiff !== null) {
    if (daysDiff < 0) return { status: 'overdue', daysOverdue: -daysDiff };
    if (daysDiff <= RECEIVABLE_DUE_SOON_DAYS) return { status: 'due_soon', daysOverdue: 0 };
    return { status: 'pending', daysOverdue: 0 };
  }
  if (inst.bucket === 'overdue') return { status: 'overdue', daysOverdue: 1 };
  if (inst.bucket === 'due_soon') return { status: 'due_soon', daysOverdue: 0 };
  return { status: 'pending', daysOverdue: 0 };
}

function classifyDepositStatus(
  dep: SignRadarDepositItem,
  todayYmd: string,
): { status: CounterpartyReceivableStatus; daysOverdue: number; resolvedDueDate: string | null } {
  const dueDateRaw = dep.dueDate?.trim() || null;
  let daysDiff: number | null = dueDateRaw ? diffDossierYmdDays(dueDateRaw, todayYmd) : null;
  if (
    daysDiff === null &&
    typeof dep.daysUntilDue === 'number' &&
    Number.isFinite(dep.daysUntilDue)
  ) {
    daysDiff = Math.trunc(dep.daysUntilDue);
  }
  const resolvedDueDate =
    dueDateRaw ?? (daysDiff !== null ? addDaysToYmd(todayYmd, daysDiff) : null);

  if (daysDiff !== null) {
    if (daysDiff < 0) {
      return { status: 'overdue', daysOverdue: -daysDiff, resolvedDueDate };
    }
    if (daysDiff <= RECEIVABLE_DUE_SOON_DAYS) {
      return { status: 'due_soon', daysOverdue: 0, resolvedDueDate };
    }
  }
  return { status: 'pending', daysOverdue: 0, resolvedDueDate };
}

function compareReceivables(a: CounterpartyReceivableItem, b: CounterpartyReceivableItem): number {
  const sevDiff = RECEIVABLE_STATUS_SEVERITY[b.status] - RECEIVABLE_STATUS_SEVERITY[a.status];
  if (sevDiff !== 0) return sevDiff;
  if (a.daysOverdue !== b.daysOverdue) return b.daysOverdue - a.daysOverdue;
  const aDue = a.dueDate ?? '9999-12-31';
  const bDue = b.dueDate ?? '9999-12-31';
  if (aDue !== bDue) return aDue.localeCompare(bDue);
  return a.id.localeCompare(b.id);
}

function resolveChainDaysUntilExpiry(
  chain: SignCounterpartyChain,
  renewalByEnvelopeId: Map<string, SignObligationRenewalListItem>,
  todayYmd: string,
): number | null {
  const matchedRenewal =
    renewalByEnvelopeId.get(chain.latestTerms.sourceEnvelopeId) ??
    renewalByEnvelopeId.get(chain.rootEnvelopeId);
  if (
    matchedRenewal &&
    typeof matchedRenewal.daysUntilExpiry === 'number' &&
    Number.isFinite(matchedRenewal.daysUntilExpiry)
  ) {
    return matchedRenewal.daysUntilExpiry;
  }
  return diffDossierYmdDays(chain.latestTerms.expiryDate, todayYmd);
}

export function buildCounterpartyDossiers(
  input: BuildCounterpartyDossiersInput,
): CounterpartyDossierRecord[] {
  const todayYmd =
    input.todayYmd && parseYmdUtcMs(input.todayYmd) !== null
      ? input.todayYmd.trim()
      : getTodayYmdUtc();
  const groups = input.groups;
  const installments = input.installments ?? [];
  const deposits = input.deposits ?? [];
  const renewalItems = input.renewalItems ?? [];

  const envelopeToGroupKey = new Map<string, string>();
  const emailEntries: Array<readonly [string, string]> = [];
  const nameEntries: Array<readonly [string, string]> = [];

  for (const group of groups) {
    for (const chain of group.chains) {
      envelopeToGroupKey.set(chain.rootEnvelopeId, group.counterpartyKey);
      envelopeToGroupKey.set(chain.latestTerms.sourceEnvelopeId, group.counterpartyKey);
      for (const node of chain.nodes) {
        envelopeToGroupKey.set(node.id, group.counterpartyKey);
      }
    }
    const normEmail = normalizeLookupKey(group.email);
    if (normEmail) emailEntries.push([normEmail, group.counterpartyKey]);
    const normName = normalizeLookupKey(group.displayName);
    if (normName) nameEntries.push([normName, group.counterpartyKey]);
  }

  const emailToGroupKey = buildUniqueLookup(emailEntries);
  const nameToGroupKey = buildUniqueLookup(nameEntries);

  const renewalByEnvelopeId = new Map<string, SignObligationRenewalListItem>();
  for (const item of renewalItems) {
    renewalByEnvelopeId.set(item.envelope.id, item);
  }

  const receivablesByGroup = new Map<string, CounterpartyReceivableItem[]>();
  const seenInstallmentIds = new Set<string>();
  const seenEnvelopeMemo = new Set<string>();

  const resolveGroupKey = (
    envelopeId: string,
    signerEmail?: string | null | undefined,
    signerName?: string | null | undefined,
  ): string | null => {
    const byEnvelope = envelopeToGroupKey.get(envelopeId);
    if (byEnvelope) return byEnvelope;
    const normEmail = normalizeLookupKey(signerEmail);
    if (normEmail) {
      const byEmail = emailToGroupKey.get(normEmail);
      if (byEmail) return byEmail;
    }
    const normName = normalizeLookupKey(signerName);
    if (normName) {
      const byName = nameToGroupKey.get(normName);
      if (byName) return byName;
    }
    return null;
  };

  for (const inst of installments) {
    if (inst.envelopeStatus === 'voided' || inst.envelopeStatus === 'declined') continue;
    const groupKey = resolveGroupKey(inst.envelopeId, inst.signerEmail, inst.signerName);
    if (!groupKey) continue;

    const amountDec = parseDecimalSafe(inst.amount);
    if (!amountDec) continue;

    const { status, daysOverdue } = classifyInstallmentStatus(inst, todayYmd);
    if (inst.envelopeStatus === 'expired' && status !== 'paid') continue;

    const paymentCode = inst.paymentCode.trim();
    const memoKey = `${inst.envelopeId}::${paymentCode.toUpperCase()}`;
    if (seenInstallmentIds.has(inst.id)) continue;
    if (paymentCode.length > 0 && seenEnvelopeMemo.has(memoKey)) continue;
    seenInstallmentIds.add(inst.id);
    if (paymentCode.length > 0) seenEnvelopeMemo.add(memoKey);

    const currency = normalizeCurrency(inst.currency);
    const list = receivablesByGroup.get(groupKey) ?? [];
    list.push({
      id: inst.id,
      kind: 'installment',
      envelopeId: inst.envelopeId,
      envelopeTitle: inst.envelopeTitle.trim(),
      label: `#${String(inst.seq)} - ${inst.label.trim()}`,
      amount: canonicalAmountString(amountDec, currency),
      currency,
      dueDate: inst.dueDate?.trim() || null,
      status,
      daysOverdue,
      paymentCode,
      reminderCount: inst.reminderCount,
    });
    receivablesByGroup.set(groupKey, list);
  }

  for (const dep of deposits) {
    const groupKey = resolveGroupKey(dep.envelopeId, null, dep.signerName);
    if (!groupKey) continue;

    const amountDec = parseDecimalSafe(dep.amount);
    if (!amountDec) continue;

    const memoToken = dep.memoToken.trim();
    const depositId = `deposit:${dep.envelopeId}:${memoToken || dep.dueDate?.trim() || 'default'}`;
    const memoKey = `${dep.envelopeId}::${memoToken.toUpperCase()}`;
    if (seenInstallmentIds.has(depositId)) continue;
    if (memoToken.length > 0 && seenEnvelopeMemo.has(memoKey)) continue;
    seenInstallmentIds.add(depositId);
    if (memoToken.length > 0) seenEnvelopeMemo.add(memoKey);

    const currency = normalizeCurrency(dep.currency);
    const { status, daysOverdue, resolvedDueDate } = classifyDepositStatus(dep, todayYmd);
    const list = receivablesByGroup.get(groupKey) ?? [];
    list.push({
      id: depositId,
      kind: 'deposit',
      envelopeId: dep.envelopeId,
      envelopeTitle: dep.title.trim(),
      label: 'VietQR',
      amount: canonicalAmountString(amountDec, currency),
      currency,
      dueDate: resolvedDueDate,
      status,
      daysOverdue,
      paymentCode: memoToken,
      reminderCount: dep.signerNoticeAt ? 1 : 0,
    });
    receivablesByGroup.set(groupKey, list);
  }

  return groups.map((group) => {
    const contractValuesMap = new Map<string, { sum: DecimalValue; count: number }>();
    const contracts: CounterpartyDossierContractRow[] = [];
    const seenNodeIds = new Set<string>();

    let completedCount = 0;
    let expiringChainsCount = 0;
    let expiredChainsCount = 0;
    let nearestExpiryDate: string | null = null;
    let nearestDaysUntilExpiry: number | null = null;
    let pendingObligationCount = 0;
    let overdueObligationCount = 0;
    const countedObligationEnvelopes = new Set<string>();

    for (const chain of group.chains) {
      const chainDaysUntilExpiry = resolveChainDaysUntilExpiry(
        chain,
        renewalByEnvelopeId,
        todayYmd,
      );
      const isChainExpired =
        chain.latestTerms.isExpired ||
        chain.latestTerms.sourceStatus === 'expired' ||
        (chainDaysUntilExpiry !== null && chainDaysUntilExpiry < 0);
      const isChainExpiringSoon =
        !isChainExpired &&
        (chain.latestTerms.isExpiringSoon ||
          (chainDaysUntilExpiry !== null &&
            chainDaysUntilExpiry >= 0 &&
            chainDaysUntilExpiry <= EXPIRING_SOON_DAYS));

      if (isChainExpiringSoon) expiringChainsCount += 1;
      if (isChainExpired) expiredChainsCount += 1;

      if (
        chain.latestTerms.sourceStatus !== 'voided' &&
        chain.latestTerms.sourceStatus !== 'declined'
      ) {
        accumulateCurrencyAmount(
          contractValuesMap,
          chain.latestTerms.contractValue,
          chain.latestTerms.currency,
        );
      }

      if (
        chain.latestTerms.expiryDate &&
        chain.latestTerms.sourceStatus !== 'voided' &&
        chain.latestTerms.sourceStatus !== 'declined'
      ) {
        const candidateDays = chainDaysUntilExpiry;
        const shouldReplace =
          nearestExpiryDate === null ||
          (candidateDays !== null &&
            nearestDaysUntilExpiry !== null &&
            candidateDays < nearestDaysUntilExpiry) ||
          (candidateDays === null &&
            nearestDaysUntilExpiry === null &&
            chain.latestTerms.expiryDate < nearestExpiryDate);
        if (shouldReplace) {
          nearestExpiryDate = chain.latestTerms.expiryDate;
          nearestDaysUntilExpiry = candidateDays;
        }
      }

      for (const node of chain.nodes) {
        if (seenNodeIds.has(node.id)) continue;
        seenNodeIds.add(node.id);
        if (node.status === 'completed') completedCount += 1;
        const renewalItem = renewalByEnvelopeId.get(node.id);
        if (renewalItem && !countedObligationEnvelopes.has(node.id)) {
          countedObligationEnvelopes.add(node.id);
          pendingObligationCount += renewalItem.pendingObligationCount;
          overdueObligationCount += renewalItem.overdueObligationCount;
        }
        const isLatestTerms = node.id === chain.latestTerms.sourceEnvelopeId;
        contracts.push({
          chainRootId: chain.rootEnvelopeId,
          node,
          isLatestTerms,
          isExpiringSoon: isLatestTerms ? isChainExpiringSoon : false,
          isExpired: isLatestTerms ? isChainExpired : node.status === 'expired',
          daysUntilExpiry: isLatestTerms
            ? chainDaysUntilExpiry
            : diffDossierYmdDays(node.expiryDate, todayYmd),
          pendingObligationCount: renewalItem?.pendingObligationCount ?? 0,
          overdueObligationCount: renewalItem?.overdueObligationCount ?? 0,
        });
      }
    }

    const receivables = [...(receivablesByGroup.get(group.counterpartyKey) ?? [])].sort(
      compareReceivables,
    );

    const outstandingMap = new Map<string, { sum: DecimalValue; count: number }>();
    const overdueMap = new Map<string, { sum: DecimalValue; count: number }>();
    const paidMap = new Map<string, { sum: DecimalValue; count: number }>();

    let overdueItemCount = 0;
    let maxDaysOverdue = 0;

    for (const rec of receivables) {
      if (rec.status === 'overdue') {
        overdueItemCount += 1;
        if (rec.daysOverdue > maxDaysOverdue) maxDaysOverdue = rec.daysOverdue;
        accumulateCurrencyAmount(overdueMap, rec.amount, rec.currency);
        accumulateCurrencyAmount(outstandingMap, rec.amount, rec.currency);
      } else if (rec.status === 'due_soon' || rec.status === 'pending') {
        accumulateCurrencyAmount(outstandingMap, rec.amount, rec.currency);
      } else if (rec.status === 'paid') {
        accumulateCurrencyAmount(paidMap, rec.amount, rec.currency);
      }
    }

    return {
      counterpartyKey: group.counterpartyKey,
      displayName: group.displayName,
      email: group.email,
      group,
      latestActivityAt: group.latestActivityAt,
      totalContracts: group.totalContracts,
      activeCount: group.activeCount,
      completedCount,
      expiringCount: Math.max(group.expiringCount, expiringChainsCount),
      expiredCount: expiredChainsCount,
      nearestExpiryDate,
      nearestDaysUntilExpiry,
      contractValuesByCurrency: sortCurrencyTotals(contractValuesMap),
      outstandingReceivablesByCurrency: sortCurrencyTotals(outstandingMap),
      overdueReceivablesByCurrency: sortCurrencyTotals(overdueMap),
      paidReceivablesByCurrency: sortCurrencyTotals(paidMap),
      overdueItemCount,
      maxDaysOverdue,
      pendingObligationCount,
      overdueObligationCount,
      contracts,
      receivables,
    };
  });
}

export function summarizeCounterpartyPortfolio(
  dossiers: readonly CounterpartyDossierRecord[],
): CounterpartyPortfolioSummary {
  let expiringCounterparties = 0;
  let overduePaymentCounterparties = 0;
  let totalContracts = 0;

  for (const dossier of dossiers) {
    totalContracts += dossier.totalContracts;
    if (dossier.expiringCount > 0 || dossier.expiredCount > 0) {
      expiringCounterparties += 1;
    }
    if (dossier.overdueItemCount > 0) {
      overduePaymentCounterparties += 1;
    }
  }

  return {
    totalCounterparties: dossiers.length,
    expiringCounterparties,
    overduePaymentCounterparties,
    totalContracts,
    contractValuesByCurrency: sumCurrencyTotalGroups(
      dossiers.map((d) => d.contractValuesByCurrency),
    ),
    outstandingReceivablesByCurrency: sumCurrencyTotalGroups(
      dossiers.map((d) => d.outstandingReceivablesByCurrency),
    ),
    overdueReceivablesByCurrency: sumCurrencyTotalGroups(
      dossiers.map((d) => d.overdueReceivablesByCurrency),
    ),
  };
}

export function filterCounterpartyDossiers(
  dossiers: readonly CounterpartyDossierRecord[],
  filter: CounterpartyDossierFilter,
): CounterpartyDossierRecord[] {
  if (filter === 'all') return [...dossiers];
  if (filter === 'expiring') {
    return dossiers.filter((d) => d.expiringCount > 0 || d.expiredCount > 0);
  }
  return dossiers.filter((d) => d.overdueItemCount > 0);
}

function compareActivityDesc(a: CounterpartyDossierRecord, b: CounterpartyDossierRecord): number {
  if (a.latestActivityAt !== b.latestActivityAt) {
    return b.latestActivityAt.localeCompare(a.latestActivityAt);
  }
  return a.displayName.localeCompare(b.displayName);
}

export function sortCounterpartyDossiers(
  dossiers: readonly CounterpartyDossierRecord[],
  sort: CounterpartyDossierSort,
): CounterpartyDossierRecord[] {
  const copy = [...dossiers];
  if (sort === 'activity') {
    return copy.sort(compareActivityDesc);
  }
  if (sort === 'expiring_soon') {
    return copy.sort((a, b) => {
      const aUrgent = a.expiringCount > 0 || a.expiredCount > 0 ? 1 : 0;
      const bUrgent = b.expiringCount > 0 || b.expiredCount > 0 ? 1 : 0;
      if (aUrgent !== bUrgent) return bUrgent - aUrgent;
      const aDays = a.nearestDaysUntilExpiry ?? Number.POSITIVE_INFINITY;
      const bDays = b.nearestDaysUntilExpiry ?? Number.POSITIVE_INFINITY;
      if (aDays !== bDays) return aDays - bDays;
      const aDate = a.nearestExpiryDate ?? '9999-12-31';
      const bDate = b.nearestExpiryDate ?? '9999-12-31';
      if (aDate !== bDate) return aDate.localeCompare(bDate);
      return compareActivityDesc(a, b);
    });
  }
  return copy.sort((a, b) => {
    const aHasOverdue = a.overdueItemCount > 0 ? 1 : 0;
    const bHasOverdue = b.overdueItemCount > 0 ? 1 : 0;
    if (aHasOverdue !== bHasOverdue) return bHasOverdue - aHasOverdue;
    if (a.maxDaysOverdue !== b.maxDaysOverdue) return b.maxDaysOverdue - a.maxDaysOverdue;
    if (a.overdueItemCount !== b.overdueItemCount) return b.overdueItemCount - a.overdueItemCount;
    // Compare exact Decimal overdue exposure only when both share the same single currency
    // (never add or equate mixed currencies like USD and VND).
    if (
      a.overdueReceivablesByCurrency.length === 1 &&
      b.overdueReceivablesByCurrency.length === 1 &&
      a.overdueReceivablesByCurrency[0]!.currency === b.overdueReceivablesByCurrency[0]!.currency
    ) {
      const cmp = b.overdueReceivablesByCurrency[0]!.decimal.comparedTo(
        a.overdueReceivablesByCurrency[0]!.decimal,
      );
      if (cmp !== 0) return cmp;
    }
    if (a.overdueReceivablesByCurrency.length !== b.overdueReceivablesByCurrency.length) {
      return b.overdueReceivablesByCurrency.length - a.overdueReceivablesByCurrency.length;
    }
    return compareActivityDesc(a, b);
  });
}

export function buildDeterministicCounterpartyBrief(
  dossier: CounterpartyDossierRecord,
  locale: DossierLocale,
): readonly string[] {
  const valueText = formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale);
  const outstandingText = formatCurrencyTotalsInline(
    dossier.outstandingReceivablesByCurrency,
    locale,
  );
  const overdueText = formatCurrencyTotalsInline(dossier.overdueReceivablesByCurrency, locale);

  if (locale === 'en') {
    const line1 =
      dossier.contractValuesByCurrency.length > 0
        ? `${dossier.displayName} has ${String(dossier.totalContracts)} contract(s) (${String(dossier.activeCount)} active), confirmed value: ${valueText}.`
        : `${dossier.displayName} has ${String(dossier.totalContracts)} contract(s) (${String(dossier.activeCount)} active), with no confirmed value recorded yet.`;

    const line2 =
      dossier.expiredCount > 0 || dossier.expiringCount > 0
        ? `Renewal watch: ${String(dossier.expiringCount)} expiring soon, ${String(dossier.expiredCount)} expired${
            dossier.nearestExpiryDate
              ? ` (nearest expiry ${formatDossierDateDisplay(dossier.nearestExpiryDate)}).`
              : '.'
          }`
        : dossier.nearestExpiryDate
          ? `No contracts expiring soon (nearest expiry ${formatDossierDateDisplay(dossier.nearestExpiryDate)}).`
          : 'No contract expiry dates recorded yet.';

    const line3 =
      dossier.overdueItemCount > 0
        ? `Payment follow-up needed: ${String(dossier.overdueItemCount)} overdue VietQR item(s) totaling ${overdueText} (max ${String(dossier.maxDaysOverdue)}d overdue).`
        : dossier.outstandingReceivablesByCurrency.length > 0
          ? `Receivables on track: ${outstandingText} outstanding with no overdue VietQR items.`
          : 'No unpaid VietQR deposits or installments linked to this counterparty.';

    return [line1, line2, line3];
  }

  const line1 =
    dossier.contractValuesByCurrency.length > 0
      ? `${dossier.displayName} có ${String(dossier.totalContracts)} hợp đồng (${String(dossier.activeCount)} đang hiệu lực), giá trị xác nhận: ${valueText}.`
      : `${dossier.displayName} có ${String(dossier.totalContracts)} hợp đồng (${String(dossier.activeCount)} đang hiệu lực), chưa ghi nhận giá trị xác nhận.`;

  const line2 =
    dossier.expiredCount > 0 || dossier.expiringCount > 0
      ? `Theo dõi gia hạn: ${String(dossier.expiringCount)} sắp hết hạn, ${String(dossier.expiredCount)} đã hết hạn${
          dossier.nearestExpiryDate
            ? ` (hạn gần nhất ${formatDossierDateDisplay(dossier.nearestExpiryDate)}).`
            : '.'
        }`
      : dossier.nearestExpiryDate
        ? `Chưa có hợp đồng sắp hết hạn (hạn gần nhất ${formatDossierDateDisplay(dossier.nearestExpiryDate)}).`
        : 'Chưa ghi nhận ngày hết hạn hợp đồng.';

  const line3 =
    dossier.overdueItemCount > 0
      ? `Cần nhắc thanh toán: ${String(dossier.overdueItemCount)} khoản VietQR quá hạn, tổng ${overdueText} (trễ tối đa ${String(dossier.maxDaysOverdue)} ngày).`
      : dossier.outstandingReceivablesByCurrency.length > 0
        ? `Công nợ đúng hạn: còn ${outstandingText} chưa thu, chưa có khoản VietQR quá hạn.`
        : 'Chưa có khoản cọc hoặc đợt thanh toán VietQR chưa thu của đối tác này.';

  return [line1, line2, line3];
}

export function formatCounterpartyBriefCopyText(
  dossier: CounterpartyDossierRecord,
  lines: readonly string[],
  locale: DossierLocale,
  source: 'deterministic' | 'ai',
): string {
  const heading =
    locale === 'en'
      ? `Counterparty dossier: ${dossier.displayName}${dossier.email ? ` (${dossier.email})` : ''}`
      : `Hồ sơ đối tác: ${dossier.displayName}${dossier.email ? ` (${dossier.email})` : ''}`;
  const note =
    source === 'ai'
      ? locale === 'en'
        ? '[Drafted by Vy - please verify before sharing]'
        : '[Gợi ý từ Vy - vui lòng kiểm tra lại trước khi gửi]'
      : null;
  const bullets = lines.map((line, index) => `${String(index + 1)}. ${line.trim()}`);
  return [heading, ...(note ? [note] : []), ...bullets].join('\n');
}

export function sanitizeDossierCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export function buildCounterpartyDossierCsv(
  dossiers: readonly CounterpartyDossierRecord[],
  locale: DossierLocale,
): string {
  const headers =
    locale === 'en'
      ? [
          'Counterparty',
          'Email',
          'Total contracts',
          'Active',
          'Expiring soon',
          'Expired',
          'Nearest expiry',
          'Contract value (by currency)',
          'Outstanding VietQR (by currency)',
          'Overdue VietQR (by currency)',
          'Overdue items',
          'Max days overdue',
          'Latest activity',
        ]
      : [
          'Đối tác',
          'Email',
          'Tổng hợp đồng',
          'Đang hiệu lực',
          'Sắp hết hạn',
          'Đã hết hạn',
          'Hạn gần nhất',
          'Giá trị hợp đồng (theo tiền tệ)',
          'Công nợ VietQR chưa thu (theo tiền tệ)',
          'Quá hạn thanh toán (theo tiền tệ)',
          'Số khoản quá hạn',
          'Quá hạn tối đa (ngày)',
          'Hoạt động gần nhất',
        ];

  const lines: string[] = [headers.map(sanitizeDossierCsvCell).join(',')];

  for (const dossier of dossiers) {
    const row = [
      dossier.displayName,
      dossier.email ?? '',
      String(dossier.totalContracts),
      String(dossier.activeCount),
      String(dossier.expiringCount),
      String(dossier.expiredCount),
      dossier.nearestExpiryDate ?? '',
      dossier.contractValuesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale)
        : '',
      dossier.outstandingReceivablesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.outstandingReceivablesByCurrency, locale)
        : '',
      dossier.overdueReceivablesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.overdueReceivablesByCurrency, locale)
        : '',
      String(dossier.overdueItemCount),
      String(dossier.maxDaysOverdue),
      dossier.latestActivityAt.slice(0, 10),
    ];
    lines.push(row.map(sanitizeDossierCsvCell).join(','));
  }

  return `${DOSSIER_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeSlugToken(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

export function counterpartyDossierCsvFilename(todayYmd?: string, partnerSlug?: string): string {
  const safeDate = todayYmd && YMD_RE.test(todayYmd.trim()) ? todayYmd.trim() : 'export';
  const safePartner = sanitizeSlugToken(partnerSlug);
  return safePartner
    ? `ludy-sign-counterparty-${safePartner}-${safeDate}.csv`
    : `ludy-sign-counterparty-dossiers-${safeDate}.csv`;
}

export function counterpartyDossierPrintFilename(todayYmd?: string, partnerSlug?: string): string {
  const safeDate = todayYmd && YMD_RE.test(todayYmd.trim()) ? todayYmd.trim() : 'print';
  const safePartner = sanitizeSlugToken(partnerSlug) || 'dossier';
  return `ludy-sign-dossier-${safePartner}-${safeDate}.html`;
}

export function downloadCounterpartyDossierCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function escapeDossierHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function localizedRelationshipLabel(
  kind: SignCounterpartyLineageNode['relationshipKind'],
  depth: number,
  locale: DossierLocale,
): string {
  if (locale === 'en') {
    if (kind === 'addendum') return 'Addendum';
    if (kind === 'renewal') return 'Renewal';
    if (kind === 'revision') return 'Revision';
    if (kind === 'termination') return 'Termination';
    return depth === 0 ? 'Master contract' : 'Addendum';
  }
  if (kind === 'addendum') return 'Phụ lục';
  if (kind === 'renewal') return 'Gia hạn';
  if (kind === 'revision') return 'Bản sửa đổi';
  if (kind === 'termination') return 'Thanh lý';
  return depth === 0 ? 'Hợp đồng gốc' : 'Phụ lục';
}

function localizedEnvelopeStatusLabel(
  status: SignCounterpartyLineageNode['status'],
  locale: DossierLocale,
): string {
  if (locale === 'en') {
    switch (status) {
      case 'draft':
        return 'Draft';
      case 'sent':
        return 'Sent';
      case 'in_progress':
        return 'In progress';
      case 'completed':
        return 'Completed';
      case 'declined':
        return 'Declined';
      case 'voided':
        return 'Voided';
      case 'expired':
        return 'Expired';
    }
  }
  switch (status) {
    case 'draft':
      return 'Bản nháp';
    case 'sent':
      return 'Đã gửi';
    case 'in_progress':
      return 'Đang ký';
    case 'completed':
      return 'Hoàn tất';
    case 'declined':
      return 'Từ chối';
    case 'voided':
      return 'Đã hủy';
    case 'expired':
      return 'Hết hạn';
  }
}

function localizedReceivableStatusLabel(
  status: CounterpartyReceivableStatus,
  daysOverdue: number,
  locale: DossierLocale,
): string {
  if (locale === 'en') {
    switch (status) {
      case 'overdue':
        return `Overdue (${String(daysOverdue)}d)`;
      case 'due_soon':
        return 'Due soon';
      case 'pending':
        return 'Pending';
      case 'paid':
        return 'Collected';
      case 'waived':
        return 'Waived';
    }
  }
  switch (status) {
    case 'overdue':
      return `Quá hạn (${String(daysOverdue)} ngày)`;
    case 'due_soon':
      return 'Sắp đến hạn';
    case 'pending':
      return 'Chờ thanh toán';
    case 'paid':
      return 'Đã thu';
    case 'waived':
      return 'Đã miễn';
  }
}

export function buildCounterpartyDossierPrintHtml(input: CounterpartyDossierPrintInput): string {
  const { dossier, orgLabel, locale, generatedAtIso, briefLines, briefSource = 'deterministic' } =
    input;
  const isEn = locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const generatedYmd = (generatedAtIso ?? new Date().toISOString()).slice(0, 10);
  const generatedDisplay = formatDossierDateDisplay(generatedYmd);

  const docTitle = isEn
    ? `Counterparty Contract Dossier - ${dossier.displayName}`
    : `Hồ sơ hợp đồng đối tác - ${dossier.displayName}`;

  const labels = isEn
    ? {
        generated: 'Prepared',
        email: 'Email',
        kpiTotal: 'Total contracts',
        kpiActive: 'Active',
        kpiExpiring: 'Expiring / Expired',
        kpiOverdue: 'Overdue VietQR',
        sectionFinancial: '1. Financial rollup (by currency)',
        finContractValue: 'Confirmed contract value',
        finOutstanding: 'Outstanding VietQR',
        finOverdue: 'Overdue VietQR',
        finCollected: 'Collected VietQR',
        sectionBrief:
          briefSource === 'ai' ? '2. Counterparty brief (Vy advisory)' : '2. Counterparty brief',
        vyNote: 'Drafted by Vy for review. Verify against signed documents before external sharing.',
        sectionContracts: '3. Contract lineage',
        colContract: 'Contract',
        colKind: 'Type',
        colStatus: 'Status',
        colExpiry: 'Expiry',
        colValue: 'Value',
        latestTag: 'Latest terms',
        sectionReceivables: '4. VietQR deposits and installments',
        colRecType: 'Type',
        colRecItem: 'Contract / Item',
        colRecDue: 'Due date',
        colRecStatus: 'Status',
        colRecAmount: 'Amount',
        kindInstallment: 'Installment',
        kindDeposit: 'Deposit',
        noReceivables: 'No VietQR deposits or installments linked to this counterparty.',
        footerNote:
          'Generated from Ludy Contract Vault. Figures are strictly separated by currency; review source documents before booking or payment follow-up.',
      }
    : {
        generated: 'Ngày lập',
        email: 'Email',
        kpiTotal: 'Tổng hợp đồng',
        kpiActive: 'Đang hiệu lực',
        kpiExpiring: 'Sắp / Đã hết hạn',
        kpiOverdue: 'Khoản VietQR quá hạn',
        sectionFinancial: '1. Tổng hợp tài chính (tách theo tiền tệ)',
        finContractValue: 'Giá trị hợp đồng xác nhận',
        finOutstanding: 'Công nợ VietQR chưa thu',
        finOverdue: 'VietQR quá hạn',
        finCollected: 'VietQR đã thu',
        sectionBrief:
          briefSource === 'ai' ? '2. Tóm tắt đối tác (gợi ý từ Vy)' : '2. Tóm tắt tình trạng đối tác',
        vyNote: 'Nội dung do Vy gợi ý. Vui lòng đối chiếu hợp đồng gốc trước khi gửi ra ngoài.',
        sectionContracts: '3. Danh sách chuỗi hợp đồng',
        colContract: 'Hợp đồng',
        colKind: 'Loại',
        colStatus: 'Trạng thái',
        colExpiry: 'Ngày hết hạn',
        colValue: 'Giá trị',
        latestTag: 'Hiệu lực mới nhất',
        sectionReceivables: '4. Đợt thanh toán và đặt cọc VietQR',
        colRecType: 'Loại',
        colRecItem: 'Hợp đồng / Khoản mục',
        colRecDue: 'Hạn thanh toán',
        colRecStatus: 'Trạng thái',
        colRecAmount: 'Số tiền',
        kindInstallment: 'Đợt thanh toán',
        kindDeposit: 'Đặt cọc',
        noReceivables: 'Chưa có khoản đặt cọc hoặc đợt thanh toán VietQR gắn với đối tác này.',
        footerNote:
          'Tạo từ Kho hợp đồng Ludy. Số liệu được tách riêng theo từng loại tiền tệ; vui lòng kiểm tra chứng từ gốc trước khi hạch toán hoặc nhắc thanh toán.',
      };

  const resolvedBriefLines =
    briefLines && briefLines.length > 0
      ? briefLines
      : buildDeterministicCounterpartyBrief(dossier, locale);

  const contractsRowsHtml = dossier.contracts
    .map((row) => {
      const kindLabel = localizedRelationshipLabel(row.node.relationshipKind, row.node.depth, locale);
      const statusLabel = localizedEnvelopeStatusLabel(row.node.status, locale);
      const expiryLabel = formatDossierDateDisplay(row.node.expiryDate);
      const valueLabel = row.node.contractValue
        ? formatDossierMoney(row.node.contractValue, row.node.currency, locale)
        : '-';
      const latestBadge = row.isLatestTerms
        ? ` <span class="tag">${escapeDossierHtml(labels.latestTag)}</span>`
        : '';
      return `<tr>
  <td><strong>${escapeDossierHtml(row.node.title)}</strong>${latestBadge}</td>
  <td>${escapeDossierHtml(kindLabel)}</td>
  <td>${escapeDossierHtml(statusLabel)}</td>
  <td class="num">${escapeDossierHtml(expiryLabel)}</td>
  <td class="num">${escapeDossierHtml(valueLabel)}</td>
</tr>`;
    })
    .join('\n');

  const receivablesRowsHtml =
    dossier.receivables.length === 0
      ? `<tr><td colspan="5" class="empty">${escapeDossierHtml(labels.noReceivables)}</td></tr>`
      : dossier.receivables
          .map((item) => {
            const typeLabel = item.kind === 'deposit' ? labels.kindDeposit : labels.kindInstallment;
            const statusLabel = localizedReceivableStatusLabel(item.status, item.daysOverdue, locale);
            const dueLabel = formatDossierDateDisplay(item.dueDate);
            const amountLabel = formatDossierMoney(item.amount, item.currency, locale);
            const memoSuffix = item.paymentCode ? ` (${item.paymentCode})` : '';
            return `<tr>
  <td>${escapeDossierHtml(typeLabel)}</td>
  <td><strong>${escapeDossierHtml(item.envelopeTitle)}</strong><div class="muted">${escapeDossierHtml(item.label + memoSuffix)}</div></td>
  <td class="num">${escapeDossierHtml(dueLabel)}</td>
  <td>${escapeDossierHtml(statusLabel)}</td>
  <td class="num">${escapeDossierHtml(amountLabel)}</td>
</tr>`;
          })
          .join('\n');

  const briefListHtml = resolvedBriefLines
    .map((line) => `<li>${escapeDossierHtml(line)}</li>`)
    .join('\n');

  const vyDisclaimerHtml =
    briefSource === 'ai' ? `<p class="muted">${escapeDossierHtml(labels.vyNote)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<title>${escapeDossierHtml(docTitle)}</title>
<style>
@page { size: A4 portrait; margin: 12mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 18px; font-size: 12px; line-height: 1.4; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; border-bottom: 2px solid currentColor; padding-bottom: 10px; margin-bottom: 12px; }
.org { font-size: 12px; font-weight: 600; opacity: 0.8; }
h1 { margin: 3px 0 0; font-size: 16px; font-weight: 700; }
.meta { text-align: right; font-size: 12px; opacity: 0.85; white-space: nowrap; }
h2 { font-size: 13px; font-weight: 700; margin: 12px 0 6px; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 7px 9px; }
.kpi-label { font-size: 12px; opacity: 0.72; }
.kpi-value { font-size: 14px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.fin-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 10px; }
.fin-card { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 6px; padding: 7px 9px; }
.fin-val { font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.brief-box { border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 6px; padding: 8px 10px; margin-bottom: 10px; }
.brief-box ul { margin: 4px 0 0; padding-left: 18px; }
.brief-box li { margin-bottom: 3px; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 5px 7px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 12px; }
td.empty { text-align: center; opacity: 0.65; padding: 10px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.muted { opacity: 0.72; font-size: 12px; }
.tag { display: inline-block; border: 1px solid color-mix(in srgb, currentColor 35%, transparent); border-radius: 4px; padding: 0 5px; font-size: 12px; font-weight: 600; margin-left: 4px; }
.footer { margin-top: 14px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, currentColor 20%, transparent); font-size: 12px; opacity: 0.75; }
@media print { body { padding: 0; } }
</style>
</head>
<body>
<div class="header">
  <div>
    <div class="org">${escapeDossierHtml(orgLabel)}</div>
    <h1>${escapeDossierHtml(docTitle)}</h1>
    ${dossier.email ? `<div class="muted">${escapeDossierHtml(labels.email)}: ${escapeDossierHtml(dossier.email)}</div>` : ''}
  </div>
  <div class="meta">
    <div>${escapeDossierHtml(labels.generated)}: <span class="num">${escapeDossierHtml(generatedDisplay)}</span></div>
  </div>
</div>

<div class="kpis">
  <div class="kpi"><div class="kpi-label">${escapeDossierHtml(labels.kpiTotal)}</div><div class="kpi-value">${escapeDossierHtml(String(dossier.totalContracts))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeDossierHtml(labels.kpiActive)}</div><div class="kpi-value">${escapeDossierHtml(String(dossier.activeCount))}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeDossierHtml(labels.kpiExpiring)}</div><div class="kpi-value">${escapeDossierHtml(`${String(dossier.expiringCount)} / ${String(dossier.expiredCount)}`)}</div></div>
  <div class="kpi"><div class="kpi-label">${escapeDossierHtml(labels.kpiOverdue)}</div><div class="kpi-value">${escapeDossierHtml(String(dossier.overdueItemCount))}</div></div>
</div>

<h2>${escapeDossierHtml(labels.sectionFinancial)}</h2>
<div class="fin-grid">
  <div class="fin-card"><div class="kpi-label">${escapeDossierHtml(labels.finContractValue)}</div><div class="fin-val">${escapeDossierHtml(formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale))}</div></div>
  <div class="fin-card"><div class="kpi-label">${escapeDossierHtml(labels.finOutstanding)}</div><div class="fin-val">${escapeDossierHtml(formatCurrencyTotalsInline(dossier.outstandingReceivablesByCurrency, locale))}</div></div>
  <div class="fin-card"><div class="kpi-label">${escapeDossierHtml(labels.finOverdue)}</div><div class="fin-val">${escapeDossierHtml(formatCurrencyTotalsInline(dossier.overdueReceivablesByCurrency, locale))}</div></div>
  <div class="fin-card"><div class="kpi-label">${escapeDossierHtml(labels.finCollected)}</div><div class="fin-val">${escapeDossierHtml(formatCurrencyTotalsInline(dossier.paidReceivablesByCurrency, locale))}</div></div>
</div>

<section class="brief-box">
  <h2>${escapeDossierHtml(labels.sectionBrief)}</h2>
  ${vyDisclaimerHtml}
  <ul>${briefListHtml}</ul>
</section>

<h2>${escapeDossierHtml(labels.sectionContracts)}</h2>
<table>
  <thead>
    <tr>
      <th>${escapeDossierHtml(labels.colContract)}</th>
      <th>${escapeDossierHtml(labels.colKind)}</th>
      <th>${escapeDossierHtml(labels.colStatus)}</th>
      <th class="num">${escapeDossierHtml(labels.colExpiry)}</th>
      <th class="num">${escapeDossierHtml(labels.colValue)}</th>
    </tr>
  </thead>
  <tbody>
    ${contractsRowsHtml}
  </tbody>
</table>

<h2>${escapeDossierHtml(labels.sectionReceivables)}</h2>
<table>
  <thead>
    <tr>
      <th>${escapeDossierHtml(labels.colRecType)}</th>
      <th>${escapeDossierHtml(labels.colRecItem)}</th>
      <th class="num">${escapeDossierHtml(labels.colRecDue)}</th>
      <th>${escapeDossierHtml(labels.colRecStatus)}</th>
      <th class="num">${escapeDossierHtml(labels.colRecAmount)}</th>
    </tr>
  </thead>
  <tbody>
    ${receivablesRowsHtml}
  </tbody>
</table>

<div class="footer">${escapeDossierHtml(labels.footerNote)}</div>
</body>
</html>`;
}

export function openPrintableCounterpartyDossier(html: string, fallbackFilename: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const win = window.open('', '_blank');
  if (win) {
    try {
      win.opener = null;
    } catch {
      // Ignore if opener is read-only in a restricted browser context.
    }
    win.location.replace(url);
    setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
    return true;
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
  return false;
}
