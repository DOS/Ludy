// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic AR collection intelligence (#12688): customer payment-behavior scoring,
// weighted average days overdue, chronic late payer detection, priority tier ranking, and
// Global-pack-aware follow-up cadence recommendations. Strictly decimal.js (@ludy/l10n-vn);
// zero JS float math, zero database reads, and 100% deterministic with AI off.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import {
  DEFAULT_PRE_DUE_DAYS,
  NOTICE_LEVEL_FROM_DAYS,
  availableReminderChannels,
  isCollectionPaused,
  supportsVietQrReminder,
  type ReminderChannel,
  type ReminderPackInput,
} from './payment-reminder.ts';

export const COLLECTION_PRIORITY_TIERS = ['critical', 'high', 'standard', 'watch'] as const;
export type CollectionPriorityTier = (typeof COLLECTION_PRIORITY_TIERS)[number];

export const COLLECTION_CADENCE_STEPS = [
  'pre_due_3d',
  'gentle_1',
  'firm_2',
  'final_3',
  'escalate_call',
] as const;
export type CollectionCadenceStep = (typeof COLLECTION_CADENCE_STEPS)[number];

// Chronic late payer rule (#12688): >= 2 invoices >= 30d overdue OR oldest invoice >= 60d overdue.
export const CHRONIC_LATE_MIN_INVOICES = 2;
export const CHRONIC_LATE_MIN_DAYS = 30;
export const CHRONIC_LATE_OLDEST_DAYS = 60;
export const CRITICAL_OLDEST_DAYS = 90;
export const CRITICAL_CHRONIC_WEIGHTED_DAYS = 45;

export const PRIORITY_TIER_RANK: Record<CollectionPriorityTier, number> = {
  critical: 0,
  high: 1,
  standard: 2,
  watch: 3,
};

const SAFE_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

export interface CollectionReceivableInvoice {
  documentId?: string | undefined;
  partyId: string;
  partyName: string;
  amountDue: string;
  daysOverdue: number;
  dueDate?: string | undefined;
  currency?: string | undefined;
  pausedUntil?: string | null | undefined;
}

export interface CollectionScoringOptions {
  localizationPack?: ReminderPackInput;
  bookCurrency?: string | undefined;
  preDueDays?: number | undefined;
  // ISO YYYY-MM-DD reference date used to evaluate pausedUntil via isCollectionPaused.
  asOf?: string | undefined;
  // When true, customers with an active collection pause are omitted from the priority queue.
  excludePaused?: boolean | undefined;
}

export interface CustomerCollectionScore {
  partyId: string;
  partyName: string;
  invoiceCount: number;
  overdueInvoiceCount: number;
  dueTodayInvoiceCount: number;
  preDueInvoiceCount: number;
  invoicesOver30DaysCount: number;
  totalOverdueExposure: string;
  totalOpenExposure: string;
  weightedDaysNumerator: string;
  weightedAvgDaysOverdue: string;
  oldestDaysOverdue: number;
  earliestDueDate: string | null;
  chronicLatePayer: boolean;
  collectionPaused: boolean;
  pausedUntil: string | null;
  priorityTier: CollectionPriorityTier;
  cadenceStep: CollectionCadenceStep;
  availableChannels: readonly ReminderChannel[];
  recommendedChannel: ReminderChannel;
  supportsVietQr: boolean;
}

export interface CollectionQueueSummary {
  customerCount: number;
  chronicLatePayerCount: number;
  criticalCount: number;
  highCount: number;
  standardCount: number;
  watchCount: number;
  totalOverdueExposure: string;
  portfolioWeightedAvgDaysOverdue: string;
}

function parsePositiveDecimal(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !SAFE_DECIMAL_RE.test(trimmed)) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.lessThanOrEqualTo(0)) return null;
    return dec;
  } catch {
    return null;
  }
}

function normalizeDays(raw: number): number {
  return Number.isFinite(raw) ? Math.trunc(raw) : 0;
}

function clampPreDueWindow(preDueDays?: number): number {
  const base = preDueDays !== undefined && Number.isFinite(preDueDays) ? Math.trunc(preDueDays) : DEFAULT_PRE_DUE_DAYS;
  return Math.max(1, Math.min(14, base));
}

export function classifyCollectionPriorityTier(input: {
  overdueInvoiceCount: number;
  oldestDaysOverdue: number;
  chronicLatePayer: boolean;
  weightedAvgDaysOverdue: DecimalValue;
}): CollectionPriorityTier {
  if (
    input.oldestDaysOverdue >= CRITICAL_OLDEST_DAYS ||
    (input.chronicLatePayer && input.weightedAvgDaysOverdue.greaterThanOrEqualTo(CRITICAL_CHRONIC_WEIGHTED_DAYS))
  ) {
    return 'critical';
  }
  if (input.chronicLatePayer || input.oldestDaysOverdue >= NOTICE_LEVEL_FROM_DAYS[3]) {
    return 'high';
  }
  if (input.overdueInvoiceCount > 0) {
    return 'standard';
  }
  return 'watch';
}

export function recommendCollectionCadenceStep(input: {
  priorityTier: CollectionPriorityTier;
  overdueInvoiceCount: number;
  dueTodayInvoiceCount: number;
  oldestDaysOverdue: number;
  chronicLatePayer: boolean;
}): CollectionCadenceStep {
  if (input.priorityTier === 'critical') return 'escalate_call';
  if (input.chronicLatePayer || input.oldestDaysOverdue >= NOTICE_LEVEL_FROM_DAYS[3]) return 'final_3';
  if (input.oldestDaysOverdue >= NOTICE_LEVEL_FROM_DAYS[2]) return 'firm_2';
  if (input.overdueInvoiceCount > 0 || input.dueTodayInvoiceCount > 0) return 'gentle_1';
  return 'pre_due_3d';
}

/**
 * Scores one customer's open/overdue receivables purely via decimal.js (zero JS float math).
 */
export function scoreCustomerCollection(
  input: {
    partyId: string;
    partyName: string;
    pausedUntil?: string | null | undefined;
    invoices: readonly Pick<CollectionReceivableInvoice, 'amountDue' | 'daysOverdue' | 'dueDate' | 'pausedUntil'>[];
  },
  options: CollectionScoringOptions = {},
): CustomerCollectionScore {
  const preDueWindow = clampPreDueWindow(options.preDueDays);
  const channels = availableReminderChannels(options.localizationPack);
  const supportsVietQr = supportsVietQrReminder(options.localizationPack, options.bookCurrency);

  let invoiceCount = 0;
  let overdueInvoiceCount = 0;
  let dueTodayInvoiceCount = 0;
  let preDueInvoiceCount = 0;
  let invoicesOver30DaysCount = 0;
  let oldestDaysOverdue = 0;
  let earliestDueDate: string | null = null;
  let pausedUntil: string | null = input.pausedUntil ?? null;
  let totalOpenExposure = new Decimal(0);
  let totalOverdueExposure = new Decimal(0);
  let weightedDaysNumerator = new Decimal(0);

  for (const invoice of input.invoices) {
    if (invoice.pausedUntil && (pausedUntil === null || invoice.pausedUntil > pausedUntil)) {
      pausedUntil = invoice.pausedUntil;
    }
    const amount = parsePositiveDecimal(invoice.amountDue);
    if (!amount) continue;
    const days = normalizeDays(invoice.daysOverdue);
    invoiceCount += 1;
    totalOpenExposure = totalOpenExposure.plus(amount);

    if (invoice.dueDate && (earliestDueDate === null || invoice.dueDate < earliestDueDate)) {
      earliestDueDate = invoice.dueDate;
    }

    if (days >= 1) {
      overdueInvoiceCount += 1;
      totalOverdueExposure = totalOverdueExposure.plus(amount);
      weightedDaysNumerator = weightedDaysNumerator.plus(amount.times(new Decimal(days)));
      if (days > oldestDaysOverdue) oldestDaysOverdue = days;
      if (days >= CHRONIC_LATE_MIN_DAYS) invoicesOver30DaysCount += 1;
    } else if (days === 0) {
      dueTodayInvoiceCount += 1;
    } else if (days >= -preDueWindow && days <= -1) {
      preDueInvoiceCount += 1;
    }
  }

  // Classify priority on the unrounded Decimal weighted average so values like 44.95d never prematurely round up to 45d.
  const rawWeightedAvg = totalOverdueExposure.greaterThan(0)
    ? weightedDaysNumerator.dividedBy(totalOverdueExposure)
    : new Decimal(0);
  const displayWeightedAvg = rawWeightedAvg.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  const chronicLatePayer =
    invoicesOver30DaysCount >= CHRONIC_LATE_MIN_INVOICES || oldestDaysOverdue >= CHRONIC_LATE_OLDEST_DAYS;
  const collectionPaused = Boolean(options.asOf && isCollectionPaused(pausedUntil, options.asOf));
  // Active collection pauses (agreed payment plan) stay on watch/pre_due_3d instead of escalating as urgent collection calls.
  const priorityTier = collectionPaused
    ? 'watch'
    : classifyCollectionPriorityTier({
        overdueInvoiceCount,
        oldestDaysOverdue,
        chronicLatePayer,
        weightedAvgDaysOverdue: rawWeightedAvg,
      });
  const cadenceStep = collectionPaused
    ? 'pre_due_3d'
    : recommendCollectionCadenceStep({
        priorityTier,
        overdueInvoiceCount,
        dueTodayInvoiceCount,
        oldestDaysOverdue,
        chronicLatePayer,
      });

  return {
    partyId: input.partyId,
    partyName: input.partyName,
    invoiceCount,
    overdueInvoiceCount,
    dueTodayInvoiceCount,
    preDueInvoiceCount,
    invoicesOver30DaysCount,
    totalOverdueExposure: canonical(totalOverdueExposure),
    totalOpenExposure: canonical(totalOpenExposure),
    weightedDaysNumerator: canonical(weightedDaysNumerator),
    weightedAvgDaysOverdue: canonical(displayWeightedAvg),
    oldestDaysOverdue,
    earliestDueDate,
    chronicLatePayer,
    collectionPaused,
    pausedUntil,
    priorityTier,
    cadenceStep,
    availableChannels: channels,
    recommendedChannel: channels[0] ?? 'email',
    supportsVietQr,
  };
}

/**
 * Deterministic comparator placing critical/high exposure first, breaking ties by decimal.js
 * exposure descending, weighted average days descending, oldest days descending, then name and id.
 */
export function compareCollectionPriority(a: CustomerCollectionScore, b: CustomerCollectionScore): number {
  const tierDiff = PRIORITY_TIER_RANK[a.priorityTier] - PRIORITY_TIER_RANK[b.priorityTier];
  if (tierDiff !== 0) return tierDiff;

  const exposureDiff = new Decimal(b.totalOverdueExposure).comparedTo(new Decimal(a.totalOverdueExposure));
  if (exposureDiff !== 0) return exposureDiff;

  const weightedDiff = new Decimal(b.weightedAvgDaysOverdue).comparedTo(new Decimal(a.weightedAvgDaysOverdue));
  if (weightedDiff !== 0) return weightedDiff;

  if (b.oldestDaysOverdue !== a.oldestDaysOverdue) return b.oldestDaysOverdue - a.oldestDaysOverdue;

  const nameDiff = a.partyName.localeCompare(b.partyName, 'en');
  if (nameDiff !== 0) return nameDiff;

  return a.partyId < b.partyId ? -1 : a.partyId > b.partyId ? 1 : 0;
}

/**
 * Groups receivable invoices by customer, scores each customer via decimal.js, and ranks the
 * Customer Follow-Up Priority Queue deterministically regardless of input row ordering.
 */
export function scoreCollectionPriorityQueue(
  invoices: readonly CollectionReceivableInvoice[],
  options: CollectionScoringOptions = {},
): CustomerCollectionScore[] {
  const byParty = new Map<
    string,
    { partyId: string; partyName: string; invoices: CollectionReceivableInvoice[] }
  >();

  for (const invoice of invoices) {
    const amount = parsePositiveDecimal(invoice.amountDue);
    if (!amount) continue;
    const key = invoice.partyId || invoice.partyName;
    const existing = byParty.get(key);
    if (existing) {
      existing.invoices.push(invoice);
    } else {
      byParty.set(key, {
        partyId: invoice.partyId,
        partyName: invoice.partyName,
        invoices: [invoice],
      });
    }
  }

  const scored: CustomerCollectionScore[] = [];
  for (const group of byParty.values()) {
    const score = scoreCustomerCollection(group, options);
    if (score.invoiceCount === 0) continue;
    if (options.excludePaused && score.collectionPaused) continue;
    scored.push(score);
  }
  return scored.sort(compareCollectionPriority);
}

/**
 * Computes exact decimal.js portfolio summary metrics across a scored collection queue.
 */
export function summarizeCollectionQueue(scores: readonly CustomerCollectionScore[]): CollectionQueueSummary {
  let chronicLatePayerCount = 0;
  let criticalCount = 0;
  let highCount = 0;
  let standardCount = 0;
  let watchCount = 0;
  let totalOverdueExposure = new Decimal(0);
  let weightedDaysNumerator = new Decimal(0);

  for (const score of scores) {
    if (score.chronicLatePayer) chronicLatePayerCount += 1;
    if (score.priorityTier === 'critical') criticalCount += 1;
    else if (score.priorityTier === 'high') highCount += 1;
    else if (score.priorityTier === 'standard') standardCount += 1;
    else watchCount += 1;

    const exposure = parsePositiveDecimal(score.totalOverdueExposure);
    if (!exposure) continue;
    totalOverdueExposure = totalOverdueExposure.plus(exposure);
    const exactNumerator = parsePositiveDecimal(score.weightedDaysNumerator);
    if (exactNumerator) {
      weightedDaysNumerator = weightedDaysNumerator.plus(exactNumerator);
    } else {
      const weighted = parsePositiveDecimal(score.weightedAvgDaysOverdue);
      if (weighted) {
        weightedDaysNumerator = weightedDaysNumerator.plus(exposure.times(weighted));
      }
    }
  }

  const portfolioWeighted = totalOverdueExposure.greaterThan(0)
    ? weightedDaysNumerator.dividedBy(totalOverdueExposure).toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    : new Decimal(0);

  return {
    customerCount: scores.length,
    chronicLatePayerCount,
    criticalCount,
    highCount,
    standardCount,
    watchCount,
    totalOverdueExposure: canonical(totalOverdueExposure),
    portfolioWeightedAvgDaysOverdue: canonical(portfolioWeighted),
  };
}
