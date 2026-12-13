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
  SignVaultAskResult,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

import { sameOriginStylesheetHrefs } from './sign-completion-handoff.ts';

type DecimalValue = InstanceType<typeof Decimal>;

export type DossierLocale = 'vi' | 'en';
export type CounterpartyDossierFilter = 'all' | 'expiring' | 'overdue_payment';
export type CounterpartyDossierSort = 'activity' | 'expiring_soon' | 'overdue_exposure';
export type CounterpartyReceivableStatus =
  | 'overdue'
  | 'reported_paid'
  | 'due_soon'
  | 'pending'
  | 'paid'
  | 'waived';
export type CounterpartyReceivablesState = 'ready' | 'partial' | 'loading' | 'unavailable';

export interface CounterpartyCurrencyTotal {
  readonly currency: string;
  readonly total: string;
  readonly decimal: DecimalValue;
  readonly count: number;
}

export interface CounterpartyReceivableItem {
  readonly id: string;
  readonly kind: 'installment' | 'vietqr';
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
  readonly nearestUpcomingExpiryDate: string | null;
  readonly nearestUpcomingDaysUntilExpiry: number | null;
  readonly contractValuesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly outstandingReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly overdueReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly reportedPaidReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly paidReceivablesByCurrency: readonly CounterpartyCurrencyTotal[];
  readonly overdueItemCount: number;
  readonly reportedPaidCount: number;
  readonly maxDaysOverdue: number;
  readonly pendingObligationCount: number;
  readonly overdueObligationCount: number;
  readonly lineageTruncated: boolean;
  readonly receivablesState: CounterpartyReceivablesState;
  readonly contracts: readonly CounterpartyDossierContractRow[];
  readonly receivables: readonly CounterpartyReceivableItem[];
}

export interface CounterpartyPortfolioSummary {
  readonly totalCounterparties: number;
  readonly expiringCounterparties: number;
  readonly overduePaymentCounterparties: number;
  readonly totalContracts: number;
  readonly receivablesState: CounterpartyReceivablesState;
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
  /**
   * When false (e.g., groups list is filtered by search or truncated), only match receivables
   * by verified envelopeId belonging to a loaded chain so cross-partner installments/deposits
   * can never attach via email or display-name fallback.
   */
  readonly allowIdentityFallback?: boolean | undefined;
  /**
   * True when the server truncated the counterparty lineage query (250-envelope scan cap),
   * so briefs, CSVs, and printable summaries surface that contract totals may be partial.
   */
  readonly lineageTruncated?: boolean | undefined;
  /**
   * Explicit status of the optional receivables/deposits data sources so callers never present
   * loading/unavailable/truncated receivables as confirmed zero debt.
   */
  readonly receivablesState?: CounterpartyReceivablesState | undefined;
}

export interface CounterpartyDossierPrintInput {
  readonly dossier: CounterpartyDossierRecord;
  readonly orgLabel: string;
  readonly locale: DossierLocale;
  readonly generatedAtIso?: string | undefined;
  readonly briefLines?: readonly string[] | undefined;
  readonly briefSource?: 'deterministic' | 'ai' | undefined;
  readonly receivablesCoverageNote?: string | null | undefined;
  /**
   * Same-origin stylesheet URLs for the blob: print tab (#8381). Omitted: read from the current document's
   * stylesheet links; an empty list keeps only the inline style (the downloaded file).
   */
  readonly stylesheetHrefs?: readonly string[] | undefined;
  /**
   * Where the document opens (#8426). 'file' (default): the downloaded file, with the inline <style>. 'tab': the
   * blob: print tab, which inherits the app's CSP (`style-src 'self'`), so it drops the inline <style> and relies on
   * the same-origin stylesheet links and utility classes; no console CSP violation.
   */
  readonly target?: 'tab' | 'file' | undefined;
}

/**
 * The app's own stylesheet links, same origin only (see sameOriginStylesheetHrefs). Empty outside a browser, or when
 * the document or location is not available (tests, SSR).
 */
export function currentDossierStylesheetHrefs(): string[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  if (typeof document.querySelectorAll !== 'function') return [];
  const origin = window.location?.origin;
  if (!origin) return [];
  try {
    const hrefs = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]'), (link) => link.href);
    return sameOriginStylesheetHrefs(hrefs, origin);
  } catch {
    return [];
  }
}

export const DOSSIER_CSV_UTF8_BOM = '\uFEFF';
export const PRINT_MAX_CONTRACT_ROWS = 8;
export const PRINT_MAX_RECEIVABLE_ROWS = 8;

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;
const MS_PER_DAY = 86_400_000;
const VN_UTC_OFFSET_MS = 7 * 3_600_000;
const RECEIVABLE_DUE_SOON_DAYS = 7;

const RECEIVABLE_STATUS_SEVERITY: Readonly<Record<CounterpartyReceivableStatus, number>> = {
  overdue: 5,
  reported_paid: 4,
  due_soon: 3,
  pending: 2,
  paid: 1,
  waived: 0,
};

/**
 * Current calendar date in Vietnam business timezone (Asia/Ho_Chi_Minh, fixed UTC+7)
 * to stay aligned with server-side radar & receivables dates between 00:00 and 07:00 VN time.
 */
export function getTodayYmdVietnam(now: Date = new Date()): string {
  const vnTime = new Date(now.getTime() + VN_UTC_OFFSET_MS);
  const y = String(vnTime.getUTCFullYear()).padStart(4, '0');
  const m = String(vnTime.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vnTime.getUTCDate()).padStart(2, '0');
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
  const safeDec = dec.isZero() ? new Decimal(0) : dec;
  if (currency === 'VND' && safeDec.isInteger()) {
    return safeDec.toFixed(0);
  }
  if (currency !== 'VND' && safeDec.decimalPlaces() <= 2) {
    return safeDec.toFixed(2);
  }
  return safeDec.toFixed();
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

function compareCurrencyCode(a: string, b: string): number {
  if (a === b) return 0;
  if (a === 'VND') return -1;
  if (b === 'VND') return 1;
  return a.localeCompare(b);
}

function sortCurrencyTotals(
  map: Map<string, { sum: DecimalValue; count: number }>,
): CounterpartyCurrencyTotal[] {
  return Array.from(map.entries())
    .sort(([a], [b]) => compareCurrencyCode(a, b))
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

  // Align with computeRadarSummary: a deposit with signerNoticeAt is awaiting bank reconciliation,
  // not overdue for a repeat customer payment nag (and not yet verified as paid).
  if (dep.signerNoticeAt && dep.signerNoticeAt.trim().length > 0) {
    return { status: 'reported_paid', daysOverdue: 0, resolvedDueDate };
  }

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
  if (!chain.latestTerms.expiryDate) return null;
  const matchedRenewal = renewalByEnvelopeId.get(chain.latestTerms.sourceEnvelopeId);
  if (
    matchedRenewal &&
    matchedRenewal.obligation.expiryDate === chain.latestTerms.expiryDate &&
    typeof matchedRenewal.daysUntilExpiry === 'number' &&
    Number.isFinite(matchedRenewal.daysUntilExpiry)
  ) {
    return matchedRenewal.daysUntilExpiry;
  }
  return diffDossierYmdDays(chain.latestTerms.expiryDate, todayYmd);
}

function resolveDefaultReceivablesState(
  input: BuildCounterpartyDossiersInput,
): CounterpartyReceivablesState {
  if (input.receivablesState) return input.receivablesState;
  if (input.installments === undefined && input.deposits === undefined) {
    return 'unavailable';
  }
  return 'ready';
}

export function buildCounterpartyDossiers(
  input: BuildCounterpartyDossiersInput,
): CounterpartyDossierRecord[] {
  const todayYmd =
    input.todayYmd && parseYmdUtcMs(input.todayYmd) !== null
      ? input.todayYmd.trim()
      : getTodayYmdVietnam();
  const groups = input.groups;
  const installments = input.installments ?? [];
  const deposits = input.deposits ?? [];
  const renewalItems = input.renewalItems ?? [];
  const allowIdentityFallback = input.allowIdentityFallback ?? true;
  const lineageTruncated = input.lineageTruncated ?? false;
  const receivablesState = resolveDefaultReceivablesState(input);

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

  const emailToGroupKey = allowIdentityFallback
    ? buildUniqueLookup(emailEntries)
    : new Map<string, string>();
  const nameToGroupKey = allowIdentityFallback
    ? buildUniqueLookup(nameEntries)
    : new Map<string, string>();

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
    if (!allowIdentityFallback) return null;
    const normEmail = normalizeLookupKey(signerEmail);
    if (normEmail) {
      // Never fall back to display name when an explicit email is present and does not match,
      // preventing cross-partner misattribution when two partners share a name.
      return emailToGroupKey.get(normEmail) ?? null;
    }
    const normName = normalizeLookupKey(signerName);
    if (normName) {
      return nameToGroupKey.get(normName) ?? null;
    }
    return null;
  };

  for (const inst of installments) {
    const groupKey = resolveGroupKey(inst.envelopeId, inst.signerEmail, inst.signerName);
    if (!groupKey) continue;

    const amountDec = parseDecimalSafe(inst.amount);
    if (!amountDec) continue;

    const { status, daysOverdue } = classifyInstallmentStatus(inst, todayYmd);
    // Retain already-collected (paid) installments even if the envelope was later voided/declined/expired,
    // while excluding open receivables on closed/invalid envelopes.
    if (
      status !== 'paid' &&
      (inst.envelopeStatus === 'voided' ||
        inst.envelopeStatus === 'declined' ||
        inst.envelopeStatus === 'expired')
    ) {
      continue;
    }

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
      kind: 'vietqr',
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
    let nearestUpcomingExpiryDate: string | null = null;
    let nearestUpcomingDaysUntilExpiry: number | null = null;
    let pendingObligationCount = 0;
    let overdueObligationCount = 0;
    const countedObligationEnvelopes = new Set<string>();

    for (const chain of group.chains) {
      const isClosedOrTerminated =
        chain.latestTerms.sourceStatus === 'voided' ||
        chain.latestTerms.sourceStatus === 'declined' ||
        (chain.latestTerms.relationshipKind === 'termination' &&
          chain.latestTerms.sourceStatus === 'completed');
      const chainDaysUntilExpiry = resolveChainDaysUntilExpiry(
        chain,
        renewalByEnvelopeId,
        todayYmd,
      );
      // Preserve authoritative expiry flags from Contract Vault's computeChainLatestTerms
      // while explicitly guarding closed/terminated chains from expiring/expired counts.
      const isChainExpired = !isClosedOrTerminated && chain.latestTerms.isExpired;
      const isChainExpiringSoon =
        !isClosedOrTerminated && !isChainExpired && chain.latestTerms.isExpiringSoon;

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

      if (chain.latestTerms.expiryDate && !isClosedOrTerminated) {
        const candidateDays = chainDaysUntilExpiry;
        const shouldReplaceNearest =
          nearestExpiryDate === null ||
          (candidateDays !== null &&
            nearestDaysUntilExpiry !== null &&
            candidateDays < nearestDaysUntilExpiry) ||
          (candidateDays === null &&
            nearestDaysUntilExpiry === null &&
            chain.latestTerms.expiryDate < nearestExpiryDate);
        if (shouldReplaceNearest) {
          nearestExpiryDate = chain.latestTerms.expiryDate;
          nearestDaysUntilExpiry = candidateDays;
        }

        if (!isChainExpired && (candidateDays === null || candidateDays >= 0)) {
          const shouldReplaceUpcoming =
            nearestUpcomingExpiryDate === null ||
            (candidateDays !== null &&
              nearestUpcomingDaysUntilExpiry !== null &&
              candidateDays < nearestUpcomingDaysUntilExpiry) ||
            (candidateDays !== null && nearestUpcomingDaysUntilExpiry === null) ||
            (candidateDays === null &&
              nearestUpcomingDaysUntilExpiry === null &&
              chain.latestTerms.expiryDate < nearestUpcomingExpiryDate);
          if (shouldReplaceUpcoming) {
            nearestUpcomingExpiryDate = chain.latestTerms.expiryDate;
            nearestUpcomingDaysUntilExpiry = candidateDays;
          }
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
          isExpired: isLatestTerms ? isChainExpired : false,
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
    const reportedPaidMap = new Map<string, { sum: DecimalValue; count: number }>();
    const paidMap = new Map<string, { sum: DecimalValue; count: number }>();

    let overdueItemCount = 0;
    let reportedPaidCount = 0;
    let maxDaysOverdue = 0;

    for (const rec of receivables) {
      if (rec.status === 'overdue') {
        overdueItemCount += 1;
        if (rec.daysOverdue > maxDaysOverdue) maxDaysOverdue = rec.daysOverdue;
        accumulateCurrencyAmount(overdueMap, rec.amount, rec.currency);
        accumulateCurrencyAmount(outstandingMap, rec.amount, rec.currency);
      } else if (rec.status === 'reported_paid') {
        reportedPaidCount += 1;
        accumulateCurrencyAmount(reportedPaidMap, rec.amount, rec.currency);
        // Reported transfers remain outstanding until bank reconciliation verifies receipt.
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
      expiringCount: group.chains.length > 0 ? expiringChainsCount : group.expiringCount,
      expiredCount: expiredChainsCount,
      nearestExpiryDate,
      nearestDaysUntilExpiry,
      nearestUpcomingExpiryDate,
      nearestUpcomingDaysUntilExpiry,
      contractValuesByCurrency: sortCurrencyTotals(contractValuesMap),
      outstandingReceivablesByCurrency: sortCurrencyTotals(outstandingMap),
      overdueReceivablesByCurrency: sortCurrencyTotals(overdueMap),
      reportedPaidReceivablesByCurrency: sortCurrencyTotals(reportedPaidMap),
      paidReceivablesByCurrency: sortCurrencyTotals(paidMap),
      overdueItemCount,
      reportedPaidCount,
      maxDaysOverdue,
      pendingObligationCount,
      overdueObligationCount,
      lineageTruncated,
      receivablesState,
      contracts,
      receivables,
    };
  });
}

export function summarizeCounterpartyPortfolio(
  dossiers: readonly CounterpartyDossierRecord[],
  receivablesStateOverride?: CounterpartyReceivablesState,
): CounterpartyPortfolioSummary {
  let expiringCounterparties = 0;
  let overduePaymentCounterparties = 0;
  let totalContracts = 0;

  for (const dossier of dossiers) {
    totalContracts += dossier.totalContracts;
    if (dossier.expiringCount > 0) {
      expiringCounterparties += 1;
    }
    if (dossier.overdueItemCount > 0) {
      overduePaymentCounterparties += 1;
    }
  }

  const receivablesState =
    receivablesStateOverride ?? dossiers[0]?.receivablesState ?? 'unavailable';

  return {
    totalCounterparties: dossiers.length,
    expiringCounterparties,
    overduePaymentCounterparties,
    totalContracts,
    receivablesState,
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
    return dossiers.filter((d) => d.expiringCount > 0);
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
      const aExpiring = a.expiringCount > 0 ? 1 : 0;
      const bExpiring = b.expiringCount > 0 ? 1 : 0;
      if (aExpiring !== bExpiring) return bExpiring - aExpiring;
      const aDays = a.nearestUpcomingDaysUntilExpiry ?? Number.POSITIVE_INFINITY;
      const bDays = b.nearestUpcomingDaysUntilExpiry ?? Number.POSITIVE_INFINITY;
      if (aDays !== bDays) return aDays - bDays;
      const aDate = a.nearestUpcomingExpiryDate ?? '9999-12-31';
      const bDate = b.nearestUpcomingExpiryDate ?? '9999-12-31';
      if (aDate !== bDate) return aDate.localeCompare(bDate);
      return compareActivityDesc(a, b);
    });
  }
  // Strict weak ordering for multi-currency overdue exposure:
  // 1) has overdue, 2) max days overdue desc, 3) overdue item count desc,
  // 4) number of overdue currencies desc, 5) primary currency code (VND first, then alpha),
  // 6) exact Decimal amount desc within the same currency group, 7) activity desc.
  return copy.sort((a, b) => {
    const aHasOverdue = a.overdueItemCount > 0 ? 1 : 0;
    const bHasOverdue = b.overdueItemCount > 0 ? 1 : 0;
    if (aHasOverdue !== bHasOverdue) return bHasOverdue - aHasOverdue;
    if (a.maxDaysOverdue !== b.maxDaysOverdue) return b.maxDaysOverdue - a.maxDaysOverdue;
    if (a.overdueItemCount !== b.overdueItemCount) return b.overdueItemCount - a.overdueItemCount;
    if (a.overdueReceivablesByCurrency.length !== b.overdueReceivablesByCurrency.length) {
      return b.overdueReceivablesByCurrency.length - a.overdueReceivablesByCurrency.length;
    }
    const aPrimary = a.overdueReceivablesByCurrency[0];
    const bPrimary = b.overdueReceivablesByCurrency[0];
    if (aPrimary && bPrimary) {
      const curCmp = compareCurrencyCode(aPrimary.currency, bPrimary.currency);
      if (curCmp !== 0) return curCmp;
      const amtCmp = bPrimary.decimal.comparedTo(aPrimary.decimal);
      if (amtCmp !== 0) return amtCmp;
    }
    return compareActivityDesc(a, b);
  });
}

/**
 * Splits Vy vault answers into up to 3 concise lines. Handles both multiline responses and
 * single-line responses after server normalization (`checkSignVaultAnswer` collapses newlines
 * to spaces, so numbered markers `1) ... 2) ... 3) ...` or `• ... • ...` may appear inline),
 * while preserving leading numeric values such as `150.000.000 VND`.
 */
export function parseVyBriefLines(answer: string): string[] {
  const newlineLines = answer
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, '').trim())
    .filter((line) => line.length > 0);
  if (newlineLines.length > 1) {
    return newlineLines.slice(0, 3);
  }

  const single = answer.trim();
  if (!single) return [];

  // Handle single-line numbered items produced after server newline collapsing: "1) ... 2) ... 3) ..."
  if (/(?:^|\s+)1[.)]\s+/.test(single) && /\s+2[.)]\s+/.test(single)) {
    const parts = single
      .split(/(?:^|\s+)[1-3][.)]\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 1) {
      return parts.slice(0, 3);
    }
  }

  // Handle single-line bullet items using bullet glyph `•`
  if (single.includes('•')) {
    const parts = single
      .split(/\s*•\s+/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 1) {
      return parts.slice(0, 3);
    }
  }

  const stripped = single.replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/, '').trim();
  return stripped.length > 0 ? [stripped] : [];
}

/**
 * Verifies that a Vy vault answer is strictly scoped to this counterparty's envelopes.
 * Rejects answers whose matched candidates or citations include any envelope outside the dossier
 * so cross-partner financial data can never leak into a counterparty brief, copy, or printout.
 */
export function verifyScopedVyBrief(
  result: SignVaultAskResult,
  dossierEnvelopeIds: ReadonlySet<string>,
): { status: 'ok'; lines: readonly string[] } | { status: 'out_of_scope' | 'empty' } {
  if (!result.summary?.answer || result.summary.citations.length === 0) {
    return { status: 'empty' };
  }
  const allCitationsInScope = result.summary.citations.every((citation) =>
    dossierEnvelopeIds.has(citation.envelopeId),
  );
  const allMatchedItemsInScope =
    result.items.length > 0 &&
    result.items.every((item) => dossierEnvelopeIds.has(item.envelopeId));
  if (!allCitationsInScope || !allMatchedItemsInScope) {
    return { status: 'out_of_scope' };
  }
  const lines = parseVyBriefLines(result.summary.answer);
  if (lines.length === 0) {
    return { status: 'empty' };
  }
  return { status: 'ok', lines };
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
  const reportedText = formatCurrencyTotalsInline(dossier.reportedPaidReceivablesByCurrency, locale);
  const upcomingDate = dossier.nearestUpcomingExpiryDate ?? dossier.nearestExpiryDate;

  if (locale === 'en') {
    const lineageNote = dossier.lineageTruncated ? ' (latest 250 contracts scanned)' : '';
    const line1 =
      dossier.contractValuesByCurrency.length > 0
        ? `${dossier.displayName} has ${String(dossier.totalContracts)} contract(s) (${String(dossier.activeCount)} active)${lineageNote}, confirmed value: ${valueText}.`
        : `${dossier.displayName} has ${String(dossier.totalContracts)} contract(s) (${String(dossier.activeCount)} active)${lineageNote}, with no confirmed value recorded yet.`;

    const line2 =
      dossier.expiringCount > 0 || dossier.expiredCount > 0
        ? `Renewal watch: ${String(dossier.expiringCount)} expiring soon, ${String(dossier.expiredCount)} expired${
            upcomingDate ? ` (nearest expiry ${formatDossierDateDisplay(upcomingDate)}).` : '.'
          }`
        : upcomingDate
          ? `No contracts expiring soon (nearest expiry ${formatDossierDateDisplay(upcomingDate)}).`
          : 'No contract expiry dates recorded yet.';

    let line3: string;
    if (dossier.receivablesState === 'loading') {
      line3 = 'VietQR receivables data is still loading; verify payment status once loaded.';
    } else if (dossier.receivablesState === 'unavailable') {
      line3 = 'VietQR receivables data could not be loaded; verify payment status separately.';
    } else if (dossier.overdueItemCount > 0) {
      const partialSuffix =
        dossier.receivablesState === 'partial' ? ' (partial portfolio snapshot).' : '.';
      line3 = `Payment follow-up needed: ${String(dossier.overdueItemCount)} overdue VietQR item(s) totaling ${overdueText} (max ${String(dossier.maxDaysOverdue)}d overdue)${partialSuffix}`;
    } else if (dossier.reportedPaidCount > 0) {
      const partialSuffix =
        dossier.receivablesState === 'partial' ? ' (partial portfolio snapshot).' : '.';
      line3 = `${String(dossier.reportedPaidCount)} VietQR payment(s) reported transferred (${reportedText}) awaiting bank reconciliation${partialSuffix}`;
    } else if (dossier.outstandingReceivablesByCurrency.length > 0) {
      line3 =
        dossier.receivablesState === 'partial'
          ? `Loaded snapshot shows ${outstandingText} outstanding with no overdue items found so far (partial coverage).`
          : `Receivables on track: ${outstandingText} outstanding with no overdue VietQR items.`;
    } else if (dossier.receivablesState === 'partial') {
      line3 = 'No unpaid VietQR items found in the latest loaded snapshot (partial coverage).';
    } else {
      line3 = 'No unpaid VietQR deposits or installments linked to this counterparty.';
    }

    return [line1, line2, line3];
  }

  const lineageNoteVi = dossier.lineageTruncated ? ' (trong 250 hồ sơ gần nhất)' : '';
  const line1 =
    dossier.contractValuesByCurrency.length > 0
      ? `${dossier.displayName} có ${String(dossier.totalContracts)} hợp đồng (${String(dossier.activeCount)} đang hiệu lực)${lineageNoteVi}, giá trị xác nhận: ${valueText}.`
      : `${dossier.displayName} có ${String(dossier.totalContracts)} hợp đồng (${String(dossier.activeCount)} đang hiệu lực)${lineageNoteVi}, chưa ghi nhận giá trị xác nhận.`;

  const line2 =
    dossier.expiringCount > 0 || dossier.expiredCount > 0
      ? `Theo dõi gia hạn: ${String(dossier.expiringCount)} sắp hết hạn, ${String(dossier.expiredCount)} đã hết hạn${
          upcomingDate ? ` (hạn gần nhất ${formatDossierDateDisplay(upcomingDate)}).` : '.'
        }`
      : upcomingDate
        ? `Chưa có hợp đồng sắp hết hạn (hạn gần nhất ${formatDossierDateDisplay(upcomingDate)}).`
        : 'Chưa ghi nhận ngày hết hạn hợp đồng.';

  let line3: string;
  if (dossier.receivablesState === 'loading') {
    line3 = 'Đang tải dữ liệu công nợ VietQR; vui lòng chờ hoàn tất trước khi đối chiếu.';
  } else if (dossier.receivablesState === 'unavailable') {
    line3 = 'Chưa tải được dữ liệu công nợ VietQR; vui lòng kiểm tra riêng tại mục Công nợ VietQR.';
  } else if (dossier.overdueItemCount > 0) {
    const partialSuffix =
      dossier.receivablesState === 'partial' ? ' (dữ liệu tổng hợp một phần).' : '.';
    line3 = `Cần nhắc thanh toán: ${String(dossier.overdueItemCount)} khoản VietQR quá hạn, tổng ${overdueText} (trễ tối đa ${String(dossier.maxDaysOverdue)} ngày)${partialSuffix}`;
  } else if (dossier.reportedPaidCount > 0) {
    const partialSuffix =
      dossier.receivablesState === 'partial' ? ' (dữ liệu tổng hợp một phần).' : '.';
    line3 = `Có ${String(dossier.reportedPaidCount)} khoản VietQR đã báo chuyển khoản (${reportedText}), đang chờ đối soát sao kê${partialSuffix}`;
  } else if (dossier.outstandingReceivablesByCurrency.length > 0) {
    line3 =
      dossier.receivablesState === 'partial'
        ? `Trong phạm vi dữ liệu đã tải: còn ${outstandingText} chưa thu, chưa thấy khoản quá hạn (dữ liệu một phần).`
        : `Công nợ đúng hạn: còn ${outstandingText} chưa thu, chưa có khoản VietQR quá hạn.`;
  } else if (dossier.receivablesState === 'partial') {
    line3 = 'Chưa thấy khoản VietQR chưa thu trong phạm vi dữ liệu đã tải (dữ liệu một phần).';
  } else {
    line3 = 'Chưa có khoản cọc hoặc đợt thanh toán VietQR chưa thu của đối tác này.';
  }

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
  const notes: string[] = [];
  if (source === 'ai') {
    notes.push(
      locale === 'en'
        ? '[Drafted by Vy - please verify before sharing]'
        : '[Gợi ý từ Vy - vui lòng kiểm tra lại trước khi gửi]',
    );
  }
  if (dossier.lineageTruncated) {
    notes.push(
      locale === 'en'
        ? '[Contract totals reflect the latest 250 envelopes scanned]'
        : '[Tổng hợp đồng chỉ tính trong 250 hồ sơ gần nhất]',
    );
  }
  if (dossier.receivablesState === 'partial') {
    notes.push(
      locale === 'en'
        ? '[Partial VietQR receivables snapshot - verify full totals in VietQR Receivables]'
        : '[Dữ liệu công nợ VietQR một phần - kiểm tra đầy đủ ở mục Công nợ VietQR]',
    );
  }
  const bullets = lines.map((line, index) => `${String(index + 1)}. ${line.trim()}`);
  return [heading, ...notes, ...bullets].join('\n');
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

function localizedReceivablesStateCsvLabel(
  state: CounterpartyReceivablesState,
  locale: DossierLocale,
): string {
  if (locale === 'en') {
    switch (state) {
      case 'ready':
        return 'Complete';
      case 'partial':
        return 'Partial snapshot';
      case 'loading':
        return 'Loading';
      case 'unavailable':
        return 'Unavailable';
    }
  }
  switch (state) {
    case 'ready':
      return 'Đầy đủ';
    case 'partial':
      return 'Một phần';
    case 'loading':
      return 'Đang tải';
    case 'unavailable':
      return 'Chưa tải được';
  }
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
          'Contracts coverage',
          'Receivables coverage',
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
          'Phạm vi dữ liệu hợp đồng',
          'Phạm vi dữ liệu công nợ',
          'Hoạt động gần nhất',
        ];

  const lines: string[] = [headers.map(sanitizeDossierCsvCell).join(',')];

  for (const dossier of dossiers) {
    const finLoaded =
      dossier.receivablesState === 'ready' || dossier.receivablesState === 'partial';
    const contractsCoverageLabel =
      locale === 'en'
        ? dossier.lineageTruncated
          ? 'Partial (latest 250)'
          : 'Complete'
        : dossier.lineageTruncated
          ? 'Một phần (250 hồ sơ gần nhất)'
          : 'Đầy đủ';
    const row = [
      dossier.displayName,
      dossier.email ?? '',
      String(dossier.totalContracts),
      String(dossier.activeCount),
      String(dossier.expiringCount),
      String(dossier.expiredCount),
      dossier.nearestUpcomingExpiryDate ?? dossier.nearestExpiryDate ?? '',
      dossier.contractValuesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale)
        : '',
      finLoaded && dossier.outstandingReceivablesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.outstandingReceivablesByCurrency, locale)
        : '',
      finLoaded && dossier.overdueReceivablesByCurrency.length > 0
        ? formatCurrencyTotalsInline(dossier.overdueReceivablesByCurrency, locale)
        : '',
      finLoaded ? String(dossier.overdueItemCount) : '',
      finLoaded ? String(dossier.maxDaysOverdue) : '',
      contractsCoverageLabel,
      localizedReceivablesStateCsvLabel(dossier.receivablesState, locale),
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
      case 'reported_paid':
        return 'Transfer reported';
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
    case 'reported_paid':
      return 'Đã báo CK (chờ đối soát)';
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

function prioritizeContractsForPrint(
  contracts: readonly CounterpartyDossierContractRow[],
): readonly CounterpartyDossierContractRow[] {
  return [...contracts].sort((a, b) => {
    const aLatest = a.isLatestTerms ? 1 : 0;
    const bLatest = b.isLatestTerms ? 1 : 0;
    if (aLatest !== bLatest) return bLatest - aLatest;
    const aExp = a.isExpiringSoon ? 1 : 0;
    const bExp = b.isExpiringSoon ? 1 : 0;
    if (aExp !== bExp) return bExp - aExp;
    return b.node.createdAt.localeCompare(a.node.createdAt);
  });
}

// Utility classes for the blob: print tab, whose inherited CSP (`style-src 'self'`) blocks the inline <style> (#8381);
// the inline style stays for the downloaded file.
const TH_CLASS = 'border border-border bg-muted px-1.5 py-1 text-left align-top text-xs font-semibold';
const TD_CLASS = 'border border-border px-1.5 py-1 text-left align-top';
const NUM_CLASS = 'text-right tabular-nums whitespace-nowrap';

/**
 * A 1-page A4 print document. Styling works in both places it opens: the inline <style> for the downloaded file, and
 * the app's same-origin stylesheet (utility classes on each element) for the blob: tab, as in Slice 73.
 */
export function buildCounterpartyDossierPrintHtml(input: CounterpartyDossierPrintInput): string {
  const {
    dossier,
    orgLabel,
    locale,
    generatedAtIso,
    briefLines,
    briefSource = 'deterministic',
    receivablesCoverageNote,
  } = input;
  const forTab = input.target === 'tab';
  const stylesheetLinksHtml = (input.stylesheetHrefs ?? currentDossierStylesheetHrefs())
    .filter((href) => /^https?:\/\//u.test(href))
    .slice(0, 8)
    .map((href) => `<link rel="stylesheet" href="${escapeDossierHtml(href)}">`)
    .join('\n');
  const isEn = locale === 'en';
  const lang = isEn ? 'en' : 'vi';
  const generatedYmd = generatedAtIso
    ? generatedAtIso.slice(0, 10)
    : getTodayYmdVietnam();
  const generatedDisplay = formatDossierDateDisplay(generatedYmd);
  const finLoaded =
    dossier.receivablesState === 'ready' || dossier.receivablesState === 'partial';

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
        finUnavailable: 'Data not loaded',
        sectionBrief:
          briefSource === 'ai' ? '2. Counterparty brief (Vy advisory)' : '2. Counterparty brief',
        vyNote: 'Drafted by Vy for review. Verify against signed documents before external sharing.',
        sectionContracts: '3. Contract lineage (1-page priority view)',
        colContract: 'Contract',
        colKind: 'Type',
        colStatus: 'Status',
        colExpiry: 'Expiry',
        colValue: 'Value',
        latestTag: 'Latest terms',
        lineageTruncatedNotice:
          'Contract lineage reflects the latest 250 envelopes scanned; older contracts for this partner may not be included.',
        moreContracts: (count: number) =>
          `+ ${String(count)} additional contract(s) included in KPI totals above; open this partner dossier in Contract Vault for the full list.`,
        sectionReceivables: '4. VietQR deposits and installments (1-page priority view)',
        colRecType: 'Type',
        colRecItem: 'Contract / Item',
        colRecDue: 'Due date',
        colRecStatus: 'Status',
        colRecAmount: 'Amount',
        kindInstallment: 'Installment',
        kindVietQr: 'VietQR payment',
        noReceivables:
          finLoaded
            ? 'No VietQR deposits or installments linked to this counterparty.'
            : 'VietQR receivables data could not be loaded at print time.',
        moreReceivables: (count: number) =>
          `+ ${String(count)} additional receivable item(s) included in financial totals above; open this partner dossier in Contract Vault for full detail.`,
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
        finUnavailable: 'Chưa tải được dữ liệu',
        sectionBrief:
          briefSource === 'ai' ? '2. Tóm tắt đối tác (gợi ý từ Vy)' : '2. Tóm tắt tình trạng đối tác',
        vyNote: 'Nội dung do Vy gợi ý. Vui lòng đối chiếu hợp đồng gốc trước khi gửi ra ngoài.',
        sectionContracts: '3. Danh sách chuỗi hợp đồng (ưu tiên 1 trang)',
        colContract: 'Hợp đồng',
        colKind: 'Loại',
        colStatus: 'Trạng thái',
        colExpiry: 'Ngày hết hạn',
        colValue: 'Giá trị',
        latestTag: 'Hiệu lực mới nhất',
        lineageTruncatedNotice:
          'Chuỗi hợp đồng chỉ quét 250 hồ sơ gần nhất; hợp đồng cũ hơn của đối tác có thể chưa được tính vào tổng.',
        moreContracts: (count: number) =>
          `+ ${String(count)} hợp đồng khác đã tính trong tổng chỉ số ở trên; mở Hồ sơ đối tác trong Kho hợp đồng để xem danh sách đầy đủ.`,
        sectionReceivables: '4. Đợt thanh toán và đặt cọc VietQR (ưu tiên 1 trang)',
        colRecType: 'Loại',
        colRecItem: 'Hợp đồng / Khoản mục',
        colRecDue: 'Hạn thanh toán',
        colRecStatus: 'Trạng thái',
        colRecAmount: 'Số tiền',
        kindInstallment: 'Đợt thanh toán',
        kindVietQr: 'Khoản thu VietQR',
        noReceivables:
          finLoaded
            ? 'Chưa có khoản đặt cọc hoặc đợt thanh toán VietQR gắn với đối tác này.'
            : 'Chưa tải được dữ liệu công nợ VietQR tại thời điểm in.',
        moreReceivables: (count: number) =>
          `+ ${String(count)} khoản thanh toán khác đã tính trong tổng tài chính ở trên; mở Hồ sơ đối tác trong Kho hợp đồng để xem chi tiết đầy đủ.`,
        footerNote:
          'Tạo từ Kho hợp đồng Ludy. Số liệu được tách riêng theo từng loại tiền tệ; vui lòng kiểm tra chứng từ gốc trước khi hạch toán hoặc nhắc thanh toán.',
      };

  const resolvedBriefLines =
    briefLines && briefLines.length > 0
      ? briefLines
      : buildDeterministicCounterpartyBrief(dossier, locale);

  const prioritizedContracts = prioritizeContractsForPrint(dossier.contracts);
  const printedContracts = prioritizedContracts.slice(0, PRINT_MAX_CONTRACT_ROWS);
  const remainingContracts = prioritizedContracts.length - printedContracts.length;

  const contractsRowsHtml = [
    ...printedContracts.map((row) => {
      const kindLabel = localizedRelationshipLabel(row.node.relationshipKind, row.node.depth, locale);
      const statusLabel = localizedEnvelopeStatusLabel(row.node.status, locale);
      const expiryLabel = formatDossierDateDisplay(row.node.expiryDate);
      const valueLabel = row.node.contractValue
        ? formatDossierMoney(row.node.contractValue, row.node.currency, locale)
        : '-';
      const latestBadge = row.isLatestTerms
        ? ` <span class="tag ml-1 inline-block rounded border border-border px-1 text-xs font-semibold">${escapeDossierHtml(labels.latestTag)}</span>`
        : '';
      return `<tr>
  <td class="${TD_CLASS}"><strong>${escapeDossierHtml(row.node.title)}</strong>${latestBadge}</td>
  <td class="${TD_CLASS}">${escapeDossierHtml(kindLabel)}</td>
  <td class="${TD_CLASS}">${escapeDossierHtml(statusLabel)}</td>
  <td class="num ${TD_CLASS} ${NUM_CLASS}">${escapeDossierHtml(expiryLabel)}</td>
  <td class="num ${TD_CLASS} ${NUM_CLASS}">${escapeDossierHtml(valueLabel)}</td>
</tr>`;
    }),
    ...(remainingContracts > 0
      ? [
          `<tr><td colspan="5" class="muted ${TD_CLASS} text-xs text-muted-foreground">${escapeDossierHtml(labels.moreContracts(remainingContracts))}</td></tr>`,
        ]
      : []),
  ].join('\n');

  const printedReceivables = dossier.receivables.slice(0, PRINT_MAX_RECEIVABLE_ROWS);
  const remainingReceivables = dossier.receivables.length - printedReceivables.length;

  const receivablesRowsHtml =
    !finLoaded || dossier.receivables.length === 0
      ? `<tr><td colspan="5" class="empty ${TD_CLASS} py-2 text-center text-muted-foreground">${escapeDossierHtml(labels.noReceivables)}</td></tr>`
      : [
          ...printedReceivables.map((item) => {
            const typeLabel = item.kind === 'vietqr' ? labels.kindVietQr : labels.kindInstallment;
            const statusLabel = localizedReceivableStatusLabel(item.status, item.daysOverdue, locale);
            const dueLabel = formatDossierDateDisplay(item.dueDate);
            const amountLabel = formatDossierMoney(item.amount, item.currency, locale);
            const memoSuffix = item.paymentCode ? ` (${item.paymentCode})` : '';
            return `<tr>
  <td class="${TD_CLASS}">${escapeDossierHtml(typeLabel)}</td>
  <td class="${TD_CLASS}"><strong>${escapeDossierHtml(item.envelopeTitle)}</strong><div class="muted text-xs text-muted-foreground">${escapeDossierHtml(item.label + memoSuffix)}</div></td>
  <td class="num ${TD_CLASS} ${NUM_CLASS}">${escapeDossierHtml(dueLabel)}</td>
  <td class="${TD_CLASS}">${escapeDossierHtml(statusLabel)}</td>
  <td class="num ${TD_CLASS} ${NUM_CLASS}">${escapeDossierHtml(amountLabel)}</td>
</tr>`;
          }),
          ...(remainingReceivables > 0
            ? [
                `<tr><td colspan="5" class="muted ${TD_CLASS} text-xs text-muted-foreground">${escapeDossierHtml(labels.moreReceivables(remainingReceivables))}</td></tr>`,
              ]
            : []),
        ].join('\n');

  const briefListHtml = resolvedBriefLines
    .map((line) => `<li>${escapeDossierHtml(line)}</li>`)
    .join('\n');

  const vyDisclaimerHtml =
    briefSource === 'ai' ? `<p class="muted text-xs text-muted-foreground">${escapeDossierHtml(labels.vyNote)}</p>` : '';

  const warningNotes: string[] = [];
  if (dossier.lineageTruncated) {
    warningNotes.push(labels.lineageTruncatedNotice);
  }
  if (receivablesCoverageNote) {
    warningNotes.push(receivablesCoverageNote);
  }
  const coverageBannerHtml =
    warningNotes.length > 0
      ? `<div class="warn-box mb-2 rounded-md border border-foreground px-2 py-1.5 font-semibold">${warningNotes.map((n) => `<div>${escapeDossierHtml(n)}</div>`).join('')}</div>`
      : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'${forTab ? '' : " 'unsafe-inline'"}; font-src 'self'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light">
<title>${escapeDossierHtml(docTitle)}</title>
${stylesheetLinksHtml}
${forTab ? '' : `<style>
@page { size: A4 portrait; margin: 10mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: CanvasText; background: Canvas; margin: 0; padding: 14px; font-size: 12px; line-height: 1.35; }
.header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; border-bottom: 2px solid currentColor; padding-bottom: 8px; margin-bottom: 10px; }
.org { font-size: 12px; font-weight: 600; opacity: 0.8; }
h1 { margin: 2px 0 0; font-size: 15px; font-weight: 700; }
.meta { text-align: right; font-size: 12px; opacity: 0.85; white-space: nowrap; }
h2 { font-size: 12px; font-weight: 700; margin: 10px 0 5px; }
.warn-box { border: 1px solid currentColor; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; font-weight: 600; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; margin-bottom: 8px; }
.kpi { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 6px; padding: 6px 8px; }
.kpi-label { font-size: 12px; opacity: 0.72; }
.kpi-value { font-size: 14px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.fin-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; margin-bottom: 8px; }
.fin-card { border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: 6px; padding: 6px 8px; }
.fin-val { font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.brief-box { border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 6px; padding: 7px 9px; margin-bottom: 8px; }
.brief-box h2 { margin-top: 0; }
.brief-box ul { margin: 4px 0 0; padding-left: 18px; }
.brief-box li { margin-bottom: 2px; }
table { width: 100%; border-collapse: collapse; margin-top: 4px; }
th, td { border: 1px solid color-mix(in srgb, currentColor 22%, transparent); padding: 4px 6px; text-align: left; vertical-align: top; }
th { background: color-mix(in srgb, currentColor 6%, transparent); font-weight: 600; font-size: 12px; }
td.empty { text-align: center; opacity: 0.65; padding: 8px; }
.num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.muted { opacity: 0.72; font-size: 12px; }
.tag { display: inline-block; border: 1px solid color-mix(in srgb, currentColor 35%, transparent); border-radius: 4px; padding: 0 4px; font-size: 12px; font-weight: 600; margin-left: 4px; }
.footer { margin-top: 10px; padding-top: 6px; border-top: 1px solid color-mix(in srgb, currentColor 20%, transparent); font-size: 12px; opacity: 0.75; }
@media print { body { padding: 0; } }
</style>`}
</head>
<body class="sign-dossier-sheet bg-background p-4 text-xs leading-snug text-foreground print:p-0">
<div class="header mb-2.5 flex items-start justify-between gap-3 border-b-2 border-foreground pb-2">
  <div>
    <div class="org text-xs font-semibold text-muted-foreground">${escapeDossierHtml(orgLabel)}</div>
    <h1 class="mt-0.5 text-base font-bold">${escapeDossierHtml(docTitle)}</h1>
    ${dossier.email ? `<div class="muted text-xs text-muted-foreground">${escapeDossierHtml(labels.email)}: ${escapeDossierHtml(dossier.email)}</div>` : ''}
  </div>
  <div class="meta whitespace-nowrap text-right text-muted-foreground">
    <div>${escapeDossierHtml(labels.generated)}: <span class="num tabular-nums">${escapeDossierHtml(generatedDisplay)}</span></div>
  </div>
</div>

${coverageBannerHtml}

<div class="kpis mb-2 grid grid-cols-4 gap-1.5">
  <div class="kpi rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.kpiTotal)}</div><div class="kpi-value mt-0.5 text-sm font-bold tabular-nums">${escapeDossierHtml(String(dossier.totalContracts))}</div></div>
  <div class="kpi rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.kpiActive)}</div><div class="kpi-value mt-0.5 text-sm font-bold tabular-nums">${escapeDossierHtml(String(dossier.activeCount))}</div></div>
  <div class="kpi rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.kpiExpiring)}</div><div class="kpi-value mt-0.5 text-sm font-bold tabular-nums">${escapeDossierHtml(`${String(dossier.expiringCount)} / ${String(dossier.expiredCount)}`)}</div></div>
  <div class="kpi rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.kpiOverdue)}</div><div class="kpi-value mt-0.5 text-sm font-bold tabular-nums">${escapeDossierHtml(finLoaded ? String(dossier.overdueItemCount) : '-')}</div></div>
</div>

<h2 class="mt-2.5 mb-1 text-xs font-bold">${escapeDossierHtml(labels.sectionFinancial)}</h2>
<div class="fin-grid mb-2 grid grid-cols-2 gap-1.5">
  <div class="fin-card rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.finContractValue)}</div><div class="fin-val mt-0.5 font-bold tabular-nums">${escapeDossierHtml(formatCurrencyTotalsInline(dossier.contractValuesByCurrency, locale))}</div></div>
  <div class="fin-card rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.finOutstanding)}</div><div class="fin-val mt-0.5 font-bold tabular-nums">${escapeDossierHtml(finLoaded ? formatCurrencyTotalsInline(dossier.outstandingReceivablesByCurrency, locale) : labels.finUnavailable)}</div></div>
  <div class="fin-card rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.finOverdue)}</div><div class="fin-val mt-0.5 font-bold tabular-nums">${escapeDossierHtml(finLoaded ? formatCurrencyTotalsInline(dossier.overdueReceivablesByCurrency, locale) : labels.finUnavailable)}</div></div>
  <div class="fin-card rounded-md border border-border px-2 py-1.5"><div class="kpi-label text-xs text-muted-foreground">${escapeDossierHtml(labels.finCollected)}</div><div class="fin-val mt-0.5 font-bold tabular-nums">${escapeDossierHtml(finLoaded ? formatCurrencyTotalsInline(dossier.paidReceivablesByCurrency, locale) : labels.finUnavailable)}</div></div>
</div>

<section class="brief-box mb-2 rounded-md border border-border p-2">
  <h2 class="mb-1 text-xs font-bold">${escapeDossierHtml(labels.sectionBrief)}</h2>
  ${vyDisclaimerHtml}
  <ul class="mt-1 list-disc pl-5">${briefListHtml}</ul>
</section>

<h2 class="mt-2.5 mb-1 text-xs font-bold">${escapeDossierHtml(labels.sectionContracts)}</h2>
<table class="mt-1 w-full border-collapse">
  <thead>
    <tr>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colContract)}</th>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colKind)}</th>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colStatus)}</th>
      <th class="num ${TH_CLASS} ${NUM_CLASS}">${escapeDossierHtml(labels.colExpiry)}</th>
      <th class="num ${TH_CLASS} ${NUM_CLASS}">${escapeDossierHtml(labels.colValue)}</th>
    </tr>
  </thead>
  <tbody>
    ${contractsRowsHtml}
  </tbody>
</table>

<h2 class="mt-2.5 mb-1 text-xs font-bold">${escapeDossierHtml(labels.sectionReceivables)}</h2>
<table class="mt-1 w-full border-collapse">
  <thead>
    <tr>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colRecType)}</th>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colRecItem)}</th>
      <th class="num ${TH_CLASS} ${NUM_CLASS}">${escapeDossierHtml(labels.colRecDue)}</th>
      <th class="${TH_CLASS}">${escapeDossierHtml(labels.colRecStatus)}</th>
      <th class="num ${TH_CLASS} ${NUM_CLASS}">${escapeDossierHtml(labels.colRecAmount)}</th>
    </tr>
  </thead>
  <tbody>
    ${receivablesRowsHtml}
  </tbody>
</table>

<div class="footer mt-2.5 border-t border-border pt-1.5 text-xs text-muted-foreground">${escapeDossierHtml(labels.footerNote)}</div>
</body>
</html>`;
}

/**
 * Opens the print document in a new tab (Blob URL, opener cleared, location.replace) and falls back to downloading
 * the HTML file when the popup is blocked or the browser throws. Returns true when a tab opened. `fallbackHtml`, when
 * given, is the document the download uses (the 'file' variant with its inline style, #8426); `html` is the tab's.
 */
export function openPrintableCounterpartyDossier(
  html: string,
  fallbackFilename: string,
  fallbackHtml?: string,
): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  let url = URL.createObjectURL(blob);
  let win: Window | null = null;
  try {
    win = window.open('', '_blank');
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
  } catch {
    // A sandbox or extension made window.open or the navigation throw: close any half-open tab and download instead.
    try {
      win?.close();
    } catch {
      // Ignore: the tab may already be gone.
    }
  }
  if (fallbackHtml !== undefined && fallbackHtml !== html) {
    URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([fallbackHtml], { type: 'text/html;charset=utf-8' }));
  }
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fallbackFilename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
  return false;
}
