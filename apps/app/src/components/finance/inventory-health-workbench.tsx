// SPDX-License-Identifier: AGPL-3.0-only
// Inventory Capital Health Workbench (Wave 8C-2, issue #11098; backed by Wave 8C-1 #11094):
// 60/90/180d+ slow-moving & dead stock aging bar and filterable table, negative-stock & unclosed
// COGS (TK 632) valuation health alerts, GL TK 152-156 vs sub-ledger tie-out, TT 48/2019/TT-BTC
// Art. 4 offline legal citation drawer, human-approved TK 2294 draft provision PeekSheet routing
// strictly to the Approval Queue (never auto-posts), clean OPC zero-state, and Ly autonomous
// PII-free executive commentary (100% deterministic fallback when AI is off; zero "Hỏi Ly" UI).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  JOURNAL_VOUCHER_COMMAND,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type FinanceInventoryHealthCommentaryOut,
  type FinanceInventoryHealthOut,
  type InternationalAccountingRegime,
  type InventoryAgingBucketKey,
  type InventorySlowDeadBucketKey,
  type InventorySlowDeadSkuRowOut,
  type JournalVoucherLineRequest,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { Decimal, money, sum } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { normalizeOrgCurrency, useOrgCurrency } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { readDecimal, showDecimal } from '../../lib/decimal-input.ts';
import { formatDate, formatDecimal, formatMoney } from '../../lib/format.ts';
import {
  buildInventorySlowDeadCsv,
  downloadInventoryHealthCsv,
  inventorySlowDeadCsvFilename,
  type InventorySlowDeadCsvLabels,
} from '../../lib/inventory-health-csv.ts';
import { scrollBehavior } from '../../lib/media.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { canEnterVoucher, minorUnitsOf } from '../../lib/vouchers.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { Empty, ErrorText, LoadError, MoneyText, PeekSheet } from '../ui.tsx';
import { LegalArticleDrawer, LegalCitationBadge } from './legal-article-drawer.tsx';
import { buildPeriodOptions, isZeroMoney, type WorkingCapitalPeriodOption } from './working-capital-workbench.tsx';

type InventoryHealthTranslator = ReturnType<typeof useTranslations<'stock.health'>>;

export type InventorySlowDeadFilter = 'all' | InventorySlowDeadBucketKey;

export type InventoryStockTab = 'inventory' | 'health' | 'movements' | 'warehouses' | 'settings';

export type InventoryProvisionBlockReason =
  | 'items_truncated'
  | 'period_locked'
  | 'pending_proposal'
  | 'negative_stock'
  | 'unpriced_moves'
  | 'unclosed_prior_periods'
  | 'waiting_shortage_1381'
  | 'negative_2294_anomaly'
  | 'not_ready';

export const FOUR_AGING_BUCKETS = [
  'active_0_59',
  'slow_60_89',
  'stagnant_90_179',
  'dead_180_plus',
] as const;

type FourAgingBucketKey = (typeof FOUR_AGING_BUCKETS)[number];

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left leading-snug';
const WRAP_BUTTON_CLASS = 'h-auto min-h-11 max-w-full whitespace-normal py-2';
const ACTION_LINK_CLASS =
  'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link whitespace-normal break-words transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50';

const AGING_BAR_CLASS: Record<FourAgingBucketKey, string> = {
  active_0_59: 'bg-success',
  slow_60_89: 'bg-warning/70',
  stagnant_90_179: 'bg-warning',
  dead_180_plus: 'bg-destructive',
};

const WHOLE_VND_TARGET_RE = /^\d{1,15}$/;
const POSITIVE_WHOLE_VND_RE = /^[1-9]\d{0,14}$/;
const SPACE_GROUPED_VND_RE = /^\d{1,3}(?: \d{3})+$/;
const DOT_GROUPED_VND_RE = /^\d{1,3}(?:\.\d{3})+$/;
const COMMA_GROUPED_VND_RE = /^\d{1,3}(?:,\d{3})+$/;
const DECIMAL_SPACE_GROUPED_EN_RE = /^\d{1,3}(?: \d{3})+(?:\.\d+)?$/;
const DECIMAL_SPACE_GROUPED_VI_RE = /^\d{1,3}(?: \d{3})+(?:,\d+)?$/;
const VN_STOCK_ACCOUNT_CODES = new Set(['152', '153', '155', '156']);
const MAX_PROVISION_DESCRIPTION_LEN = 300;
const MAX_PROVISION_NOTE_LEN = 160;

/** Fail-closed RBAC check: never authorize while org role is loading or unknown; denies viewers. */
export function isAuthorizedForInventoryProvision(
  role: string | null | undefined,
  orgLoaded: boolean,
): boolean {
  if (!orgLoaded) return false;
  return canEnterVoucher(role);
}

/** Clean OPC zero-state when an entity has zero inventory items and zero GL 152-156 / 2294 / 1381 balances. */
export function isEmptyInventoryHealth(data: FinanceInventoryHealthOut): boolean {
  return (
    data.itemsScanned === 0 &&
    isZeroMoney(data.gl.gl152) &&
    isZeroMoney(data.gl.gl153) &&
    isZeroMoney(data.gl.gl155) &&
    isZeroMoney(data.gl.gl156) &&
    isZeroMoney(data.gl.existingProvision2294) &&
    isZeroMoney(data.gl.waitingShortage1381)
  );
}

export function clampAgingBarPct(sharePct: string): number {
  const parsed = Number.parseFloat(sharePct);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  if (parsed >= 100) return 100;
  return Math.round(parsed * 10) / 10;
}

export function filterSlowDeadSkus(
  skus: readonly InventorySlowDeadSkuRowOut[],
  filter: InventorySlowDeadFilter,
): readonly InventorySlowDeadSkuRowOut[] {
  if (filter === 'all') return skus;
  return skus.filter((sku) => sku.bucket === filter);
}

export function buildInventoryPeriodOptions(
  today: string = vietnamToday(),
): WorkingCapitalPeriodOption[] {
  return buildPeriodOptions(today);
}

/**
 * Deterministic fingerprint of the loaded Inventory Capital Health snapshot so the opt-in Ly commentary
 * query cache stays strictly bound to (legalEntityId, period, asOf, aggregate metrics) and never
 * displays stale commentary after switching legal entity, period, or underlying ledger balances.
 */
export function inventoryHealthFingerprint(data: FinanceInventoryHealthOut): string {
  const bucketParts = (
    ['active_0_59', 'slow_60_89', 'stagnant_90_179', 'dead_180_plus', 'unknown_age'] as const
  ).map(
    (key: InventoryAgingBucketKey) =>
      `${data.aging.buckets[key].skuCount}:${data.aging.buckets[key].closingValue}`,
  );
  const prereq = data.provisionHint.prerequisites;
  return [
    data.legalEntityId,
    data.period,
    data.asOf,
    data.regime,
    data.costingMethod,
    String(data.itemsScanned),
    data.itemsTruncated ? '1' : '0',
    data.gl.gl152,
    data.gl.gl153,
    data.gl.gl155,
    data.gl.gl156,
    data.gl.glInventoryGross,
    data.gl.existingProvision2294,
    data.gl.negative2294Anomaly ? '1' : '0',
    data.gl.glInventoryNet,
    data.gl.waitingShortage1381,
    data.gl.subledger156Value,
    data.gl.reconciliationGap156,
    data.gl.glSubledgerMismatch ? '1' : '0',
    data.gl.periodCogs,
    String(data.gl.periodDays),
    data.gl.dioDays ?? 'null',
    ...bucketParts,
    String(data.aging.slowDeadTotalCount),
    data.aging.slowDeadTotalValue,
    data.aging.stagnantAndDeadValue,
    data.aging.dead180PlusValue,
    data.cogsHealth.status,
    String(data.cogsHealth.negativeStockCount),
    data.cogsHealth.totalEstimatedUnderstatedCogsVnd,
    String(data.cogsHealth.unpricedCount),
    data.cogsHealth.lastClosedMonth ?? 'none',
    data.cogsHealth.unclosedMonths.join(','),
    data.cogsHealth.unpostedProvisionalCogsVnd,
    prereq.periodLockedForAsOf ? '1' : '0',
    prereq.readyForProposal ? '1' : '0',
    data.provisionHint.pendingProposalId ?? 'none',
  ].join('|');
}

function buildEmptySlowDeadCounts(): Record<InventorySlowDeadBucketKey, number> {
  return {
    slow_60_89: 0,
    stagnant_90_179: 0,
    dead_180_plus: 0,
  };
}

/**
 * Locale-aware strict parser for non-negative whole-VND target provisions:
 * - plain digits and space-grouped thousands are accepted in both locales;
 * - Vietnamese ('vi') accepts dot-grouped thousands (e.g. "15.000.000") and rejects commas;
 * - English ('en') accepts comma-grouped thousands (e.g. "15,000,000") and rejects dots.
 * Prevents 1000x misinterpretation of decimal separators ("15,000" in vi or "15.000" in en).
 */
export function normalizeWholeVndTarget(text: string, locale: Locale = 'vi'): string | null {
  const value = text.trim().replace(/\s+/g, ' ');
  if (value === '') return null;
  const matchesLocale =
    WHOLE_VND_TARGET_RE.test(value) ||
    SPACE_GROUPED_VND_RE.test(value) ||
    (locale === 'vi' ? DOT_GROUPED_VND_RE.test(value) : COMMA_GROUPED_VND_RE.test(value));
  if (!matchesLocale) return null;
  const digits = value.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
  return WHOLE_VND_TARGET_RE.test(digits) ? digits : null;
}

/** Currency decimal scale supported by journal voucher lines (0 for VND/JPY/KRW, 2 for USD/EUR, up to 4). */
export function provisionCurrencyScale(bookCurrency: string = 'VND'): number {
  return Math.min(Math.max(minorUnitsOf(bookCurrency), 0), 4);
}

/**
 * Currency- and locale-aware strict parser for non-negative inventory provision targets:
 * - Zero-decimal currencies (VND, JPY, KRW): delegates to `normalizeWholeVndTarget`.
 * - Decimal book currencies (USD, EUR, GBP, KWD, etc.): accepts locale-formatted decimals and
 *   optional thousand separators up to the currency's minor units, rejecting negatives and excess
 *   precision so amounts match `zJournalAmount`.
 */
export function normalizeProvisionTarget(
  text: string,
  locale: Locale = 'vi',
  bookCurrency: string = 'VND',
): string | null {
  const minor = provisionCurrencyScale(bookCurrency);
  if (minor === 0) {
    return normalizeWholeVndTarget(text, locale);
  }
  const value = text.trim().replace(/\s+/g, ' ');
  if (value === '') return null;

  let plain: string;
  const read = readDecimal(value, locale);
  if (read.kind === 'ok') {
    plain = read.value;
  } else if (locale === 'vi' && DECIMAL_SPACE_GROUPED_VI_RE.test(value)) {
    plain = value.replace(/ /g, '').replace(',', '.');
  } else if (locale === 'en' && DECIMAL_SPACE_GROUPED_EN_RE.test(value)) {
    plain = value.replace(/ /g, '');
  } else {
    return null;
  }

  const [whole = '', fraction] = plain.split('.');
  const cleanWhole = whole.replace(/^0+(?=\d)/, '');
  if (!WHOLE_VND_TARGET_RE.test(cleanWhole)) return null;
  if (fraction === undefined) return cleanWhole;
  if (fraction.length > minor) return null;
  const cleanFraction = fraction.replace(/0+$/, '');
  return cleanFraction ? `${cleanWhole}.${cleanFraction}` : cleanWhole;
}

function canonicalProvisionDecimal(value: InstanceType<typeof Decimal>, minor: number): string {
  const fixed = value.toFixed(minor);
  if (minor === 0 || !fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

function isValidNonNegativeJournalAmount(value: string, minor: number): boolean {
  if (minor === 0) return WHOLE_VND_TARGET_RE.test(value);
  const pattern = new RegExp(`^\\d{1,15}(?:\\.\\d{1,${minor}})?$`);
  return pattern.test(value);
}

function isValidPositiveJournalAmount(value: string, minor: number): boolean {
  if (minor === 0) return POSITIVE_WHOLE_VND_RE.test(value);
  if (!isValidNonNegativeJournalAmount(value, minor)) return false;
  try {
    return money(value).greaterThan(0);
  } catch {
    return false;
  }
}

export interface InventoryProvisionDraftSuccess {
  readonly ok: true;
  readonly direction: 'top_up' | 'reversal';
  readonly targetVnd: string;
  readonly existingVnd: string;
  readonly amount: string;
  readonly currency?: string | undefined;
  readonly roundedToWholeVnd: boolean;
  readonly description: string;
  readonly lines: readonly [JournalVoucherLineRequest, JournalVoucherLineRequest];
  readonly totalDebit: string;
  readonly totalCredit: string;
  readonly request: JournalVoucherRequest;
}

export interface InventoryProvisionDraftError {
  readonly ok: false;
  readonly reason: 'empty' | 'invalid_amount' | 'no_change' | 'amount_too_large' | 'negative_2294_anomaly';
}

export type InventoryProvisionDraftResult =
  | InventoryProvisionDraftSuccess
  | InventoryProvisionDraftError;

export interface BuildInventoryProvisionDraftInput {
  readonly asOf: string;
  readonly legalEntityId: string;
  readonly proposalTag: string;
  readonly existing2294Balance: string;
  readonly negative2294Anomaly: boolean;
  readonly targetProvisionText: string;
  readonly note?: string | undefined;
  readonly accounts: { readonly expense: string; readonly provision: string };
  readonly locale: Locale;
  readonly bookCurrency?: string | undefined;
  readonly isGlobalPack?: boolean | undefined;
}

/**
 * Pure decimal.js builder for balanced inventory provision draft journal voucher proposals:
 * - top-up (target > existing): Dr expense / Cr provision
 * - reversal (target < existing): Dr provision / Cr expense
 * Always preserves `[DPHTK:<asOf>]` at the start of the voucher description for pending-proposal dedup.
 * Honors book currency precision (whole VND in VN mode; currency minor units on decimal currencies).
 */
export function buildInventoryProvisionDraft(
  params: BuildInventoryProvisionDraftInput,
): InventoryProvisionDraftResult {
  if (params.negative2294Anomaly) {
    return { ok: false, reason: 'negative_2294_anomaly' };
  }
  if (params.targetProvisionText.trim() === '') {
    return { ok: false, reason: 'empty' };
  }
  const currency = normalizeOrgCurrency(params.bookCurrency);
  const minor = provisionCurrencyScale(currency);
  const normalizedTarget = normalizeProvisionTarget(
    params.targetProvisionText,
    params.locale,
    currency,
  );
  if (normalizedTarget === null) {
    return { ok: false, reason: 'invalid_amount' };
  }

  try {
    const existingDec = money(params.existing2294Balance);
    if (existingDec.lessThan(0)) {
      return { ok: false, reason: 'negative_2294_anomaly' };
    }
    const targetDec = money(normalizedTarget);
    const rawDelta = targetDec.minus(existingDec);
    const roundedDelta = rawDelta.toDecimalPlaces(minor, Decimal.ROUND_HALF_UP);
    if (roundedDelta.isZero()) {
      return { ok: false, reason: 'no_change' };
    }

    const direction: 'top_up' | 'reversal' = roundedDelta.greaterThan(0) ? 'top_up' : 'reversal';
    const amount = canonicalProvisionDecimal(roundedDelta.abs(), minor);
    if (!isValidPositiveJournalAmount(amount, minor)) {
      return { ok: false, reason: 'amount_too_large' };
    }

    const roundedToWholeVnd = !rawDelta.equals(roundedDelta);
    const tag = params.proposalTag.trim();
    const cleanedNote = (params.note ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_PROVISION_NOTE_LEN);
    const isGlobal = params.isGlobalPack === true;
    const baseText = isGlobal
      ? direction === 'top_up'
        ? params.locale === 'en'
          ? `Inventory write-down provision top-up (NRV target ${normalizedTarget} ${currency})`
          : `Trích lập bổ sung dự phòng giảm giá hàng tồn kho (mục tiêu NRV ${normalizedTarget} ${currency})`
        : params.locale === 'en'
          ? `Inventory write-down provision reversal (NRV target ${normalizedTarget} ${currency})`
          : `Hoàn nhập dự phòng giảm giá hàng tồn kho (mục tiêu NRV ${normalizedTarget} ${currency})`
      : direction === 'top_up'
        ? params.locale === 'en'
          ? `Inventory devaluation provision top-up under Circular 48/2019 Art. 4 (NRV target ${normalizedTarget} ${currency})`
          : `Trích lập bổ sung dự phòng giảm giá HTK theo TT 48/2019 Điều 4 (mục tiêu NRV ${normalizedTarget} ${currency})`
        : params.locale === 'en'
          ? `Inventory devaluation provision reversal under Circular 48/2019 Art. 4 (NRV target ${normalizedTarget} ${currency})`
          : `Hoàn nhập dự phòng giảm giá HTK theo TT 48/2019 Điều 4 (mục tiêu NRV ${normalizedTarget} ${currency})`;

    const rawDesc = cleanedNote ? `${tag} ${baseText} - ${cleanedNote}` : `${tag} ${baseText}`;
    const description = rawDesc.slice(0, MAX_PROVISION_DESCRIPTION_LEN);

    const debitAccount =
      direction === 'top_up' ? params.accounts.expense : params.accounts.provision;
    const creditAccount =
      direction === 'top_up' ? params.accounts.provision : params.accounts.expense;

    const debitMemo = (
      isGlobal
        ? direction === 'top_up'
          ? params.locale === 'en'
            ? `Recognize inventory write-down provision expense ${tag}`
            : `Ghi nhận chi phí dự phòng giảm giá hàng tồn kho ${tag}`
          : params.locale === 'en'
            ? `Reverse inventory write-down provision ${tag}`
            : `Hoàn nhập dự phòng giảm giá hàng tồn kho ${tag}`
        : direction === 'top_up'
          ? params.locale === 'en'
            ? `Recognize inventory provision expense to TK 632 ${tag}`
            : `Ghi nhận chi phí trích lập dự phòng giảm giá HTK vào TK 632 ${tag}`
          : params.locale === 'en'
            ? `Reverse inventory devaluation provision on TK 2294 ${tag}`
            : `Hoàn nhập dự phòng giảm giá HTK trên TK 2294 ${tag}`
    ).slice(0, MAX_PROVISION_DESCRIPTION_LEN);

    const creditMemo = (
      isGlobal
        ? direction === 'top_up'
          ? params.locale === 'en'
            ? `Increase inventory write-down provision ${tag}`
            : `Tăng dự phòng giảm giá hàng tồn kho ${tag}`
          : params.locale === 'en'
            ? `Reduce cost of goods sold from inventory write-down reversal ${tag}`
            : `Ghi giảm giá vốn hàng bán do hoàn nhập dự phòng giảm giá HTK ${tag}`
        : direction === 'top_up'
          ? params.locale === 'en'
            ? `Increase inventory devaluation provision on TK 2294 ${tag}`
            : `Tăng dự phòng giảm giá HTK trên TK 2294 ${tag}`
          : params.locale === 'en'
            ? `Reduce cost of goods sold on TK 632 from TK 2294 reversal ${tag}`
            : `Ghi giảm giá vốn hàng bán TK 632 do hoàn nhập TK 2294 ${tag}`
    ).slice(0, MAX_PROVISION_DESCRIPTION_LEN);

    const lines: readonly [JournalVoucherLineRequest, JournalVoucherLineRequest] = [
      {
        account: debitAccount,
        partyId: null,
        debit: amount,
        credit: '0',
        memo: debitMemo,
      },
      {
        account: creditAccount,
        partyId: null,
        debit: '0',
        credit: amount,
        memo: creditMemo,
      },
    ];

    const totalDebit = canonicalProvisionDecimal(sum(lines.map((l) => l.debit)), minor);
    const totalCredit = canonicalProvisionDecimal(sum(lines.map((l) => l.credit)), minor);

    const request: JournalVoucherRequest = {
      date: params.asOf,
      legalEntityId: params.legalEntityId,
      description,
      lines: [...lines],
    };

    return {
      ok: true,
      direction,
      targetVnd: normalizedTarget,
      existingVnd: existingDec.toFixed(),
      amount,
      currency,
      roundedToWholeVnd,
      description,
      lines,
      totalDebit,
      totalCredit,
      request,
    };
  } catch {
    return { ok: false, reason: 'invalid_amount' };
  }
}

/** Detects 409 / DUPLICATE_PROVISION_PROPOSAL conflicts so the workbench refreshes to show the concurrent pending proposal. */
export function isInventoryProvisionConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  if (e.status === 409) return true;
  const codes = [e.code, e.data?.code];
  for (const raw of codes) {
    if (typeof raw === 'string') {
      const upper = raw.toUpperCase();
      if (
        upper === 'CONFLICT' ||
        upper === 'DUPLICATE_PROVISION_PROPOSAL' ||
        upper.includes('DUPLICATE')
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Pure decimal.js verifier confirming a provision draft is balanced (debit === credit === amount > 0) and tagged. */
export function isBalancedProvisionDraft(
  draft: InventoryProvisionDraftSuccess,
  proposalTag: string,
  bookCurrency?: string,
): boolean {
  if (draft.lines.length !== 2) return false;
  const minor = provisionCurrencyScale(bookCurrency ?? draft.currency ?? 'VND');
  if (!isValidPositiveJournalAmount(draft.amount, minor)) return false;
  if (!draft.description.includes(proposalTag)) return false;

  try {
    const expected = money(draft.amount);
    if (!expected.greaterThan(0)) return false;

    for (const line of draft.lines) {
      if (
        !isValidNonNegativeJournalAmount(line.debit, minor) ||
        !isValidNonNegativeJournalAmount(line.credit, minor)
      ) {
        return false;
      }
      const debit = money(line.debit);
      const credit = money(line.credit);
      if (debit.lessThan(0) || credit.lessThan(0)) return false;
      if (debit.greaterThan(0) === credit.greaterThan(0)) return false;
    }

    const totalDebit = sum(draft.lines.map((l) => l.debit));
    const totalCredit = sum(draft.lines.map((l) => l.credit));
    return totalDebit.equals(totalCredit) && totalDebit.equals(expected);
  } catch {
    return false;
  }
}

/** Collects every active prerequisite block preventing safe TK 2294 draft submission. */
export function getProvisionBlockingReasons(
  data: FinanceInventoryHealthOut,
  activePendingProposalId: string | null,
): InventoryProvisionBlockReason[] {
  const reasons: InventoryProvisionBlockReason[] = [];
  const p = data.provisionHint.prerequisites;
  if (data.itemsTruncated) reasons.push('items_truncated');
  if (p.periodLockedForAsOf) reasons.push('period_locked');
  if (activePendingProposalId !== null) reasons.push('pending_proposal');
  if (p.hasNegativeStock) reasons.push('negative_stock');
  if (p.hasUnpricedMoves) reasons.push('unpriced_moves');
  if (p.hasUnclosedPriorPeriods) reasons.push('unclosed_prior_periods');
  if (p.hasWaitingShortage1381) reasons.push('waiting_shortage_1381');
  if (p.negative2294Anomaly) reasons.push('negative_2294_anomaly');
  if (!p.readyForProposal && reasons.length === 0) reasons.push('not_ready');
  return reasons;
}

export function buildInventoryHealthFallbackCommentary(
  data: FinanceInventoryHealthOut,
  locale: Locale,
  t: InventoryHealthTranslator,
  bookCurrency: string = 'VND',
  isGlobal: boolean = false,
  intlStandardLabel: string = '',
): string {
  if (intlStandardLabel) {
    const intlParts: string[] = [
      t('intl.commentary.fallbackIntlSubledgerLead', {
        asOf: formatDate(data.asOf, locale),
        stock: formatMoney(data.aging.positiveStockValue, locale, bookCurrency),
        skus: String(data.aging.positiveSkuCount),
      }),
    ];
    if (!isZeroMoney(data.aging.slowDeadTotalValue)) {
      intlParts.push(
        t('commentary.fallbackSlowDead', {
          slowTotal: formatMoney(data.aging.slowDeadTotalValue, locale, bookCurrency),
          deadTotal: formatMoney(data.aging.dead180PlusValue, locale, bookCurrency),
          count: String(data.aging.slowDeadTotalCount),
        }),
      );
    }
    if (data.cogsHealth.negativeStockCount > 0) {
      intlParts.push(
        t('intl.commentary.fallbackNegativeStock', {
          count: String(data.cogsHealth.negativeStockCount),
          understated: formatMoney(
            data.cogsHealth.totalEstimatedUnderstatedCogsVnd,
            locale,
            bookCurrency,
          ),
        }),
      );
    }
    if (data.cogsHealth.unpricedCount > 0) {
      intlParts.push(
        t('cogs.unpricedTitle', {
          count: String(data.cogsHealth.unpricedCount),
        }),
      );
    }
    intlParts.push(
      t('intl.commentary.fallbackIntlGlNotice', { standard: intlStandardLabel }),
    );
    return intlParts.join(' ');
  }

  const parts: string[] = [
    t(isGlobal ? 'intl.commentary.fallbackLead' : 'commentary.fallbackLead', {
      asOf: formatDate(data.asOf, locale),
      gross: formatMoney(data.gl.glInventoryGross, locale, bookCurrency),
      net: formatMoney(data.gl.glInventoryNet, locale, bookCurrency),
    }),
  ];

  if (data.gl.dioDays !== null) {
    parts.push(
      t('commentary.fallbackDio', {
        days: formatDecimal(data.gl.dioDays, locale, 1),
      }),
    );
  }

  if (!isZeroMoney(data.aging.slowDeadTotalValue)) {
    parts.push(
      t('commentary.fallbackSlowDead', {
        slowTotal: formatMoney(data.aging.slowDeadTotalValue, locale, bookCurrency),
        deadTotal: formatMoney(data.aging.dead180PlusValue, locale, bookCurrency),
        count: String(data.aging.slowDeadTotalCount),
      }),
    );
  }

  if (data.cogsHealth.negativeStockCount > 0) {
    parts.push(
      t(isGlobal ? 'intl.commentary.fallbackNegativeStock' : 'commentary.fallbackNegativeStock', {
        count: String(data.cogsHealth.negativeStockCount),
        understated: formatMoney(data.cogsHealth.totalEstimatedUnderstatedCogsVnd, locale, bookCurrency),
      }),
    );
  }

  if (data.cogsHealth.unclosedMonths.length > 0) {
    parts.push(
      t('commentary.fallbackUnclosedMonths', {
        count: String(data.cogsHealth.unclosedMonths.length),
        cogs: formatMoney(data.cogsHealth.unpostedProvisionalCogsVnd, locale, bookCurrency),
      }),
    );
  }

  if (data.gl.glSubledgerMismatch) {
    parts.push(
      t(isGlobal ? 'intl.commentary.fallbackGlGap' : 'commentary.fallbackGlGap', {
        gap: formatMoney(data.gl.reconciliationGap156, locale, bookCurrency),
      }),
    );
  }

  if (data.gl.negative2294Anomaly) {
    parts.push(t(isGlobal ? 'intl.commentary.fallbackNegativeProvision' : 'commentary.fallbackNegative2294'));
  } else if (
    data.cogsHealth.status === 'healthy' &&
    isZeroMoney(data.aging.slowDeadTotalValue)
  ) {
    parts.push(t(isGlobal ? 'intl.commentary.fallbackHealthy' : 'commentary.fallbackHealthy'));
  }

  return parts.join(' ');
}

function buildInventorySlowDeadCsvLabels(
  t: InventoryHealthTranslator,
  data: FinanceInventoryHealthOut,
): InventorySlowDeadCsvLabels {
  return {
    headers: {
      period: t('export.csv.colPeriod'),
      asOf: t('export.csv.colAsOf'),
      skuCode: t('export.csv.colSkuCode'),
      skuName: t('export.csv.colSkuName'),
      stockAccount: t('export.csv.colStockAccount'),
      bucket: t('export.csv.colBucket'),
      daysIdle: t('export.csv.colDaysIdle'),
      closingQuantity: t('export.csv.colClosingQty'),
      unit: t('export.csv.colUnit'),
      unitCost: t('export.csv.colUnitCost'),
      closingValue: t('export.csv.colClosingValue'),
      currency: t('export.csv.colCurrency'),
      lastOutDate: t('export.csv.colLastOutDate'),
      lastInDate: t('export.csv.colLastInDate'),
      neverSold: t('export.csv.colNeverSold'),
      notes: t('export.csv.colNotes'),
    },
    buckets: {
      slow_60_89: t('aging.buckets.slow_60_89'),
      stagnant_90_179: t('aging.buckets.stagnant_90_179'),
      dead_180_plus: t('aging.buckets.dead_180_plus'),
    },
    yes: t('export.csv.yes'),
    no: t('export.csv.no'),
    itemsTruncatedRowLabel: t('export.csv.rowItemsTruncated'),
    itemsTruncatedNotice: t('export.csv.itemsTruncatedBody', {
      count: String(data.itemsScanned),
    }),
    slowDeadTruncatedRowLabel: t('export.csv.rowSlowDeadTruncated'),
    slowDeadTruncatedNotice: t('export.csv.slowDeadTruncatedBody', {
      returned: String(data.aging.slowDeadReturnedCount),
      total: String(data.aging.slowDeadTotalCount),
    }),
  };
}

function cogsStatusVariant(
  status: FinanceInventoryHealthOut['cogsHealth']['status'],
): 'success' | 'warning' | 'destructive' {
  if (status === 'critical') return 'destructive';
  if (status === 'warning') return 'warning';
  return 'success';
}

function bucketBadgeVariant(
  bucket: InventorySlowDeadBucketKey,
): 'warning' | 'destructive' | 'secondary' {
  if (bucket === 'dead_180_plus') return 'destructive';
  if (bucket === 'stagnant_90_179') return 'warning';
  return 'secondary';
}

export interface InventoryHealthWorkbenchProps {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  role?: string | null | undefined;
  orgLoaded: boolean;
  initialPeriod?: string | undefined;
  onNavigateTab?: ((tab: InventoryStockTab) => void) | undefined;
  isGlobalPack?: boolean | undefined;
  activeRegime?: InternationalAccountingRegime | null | undefined;
}

export function InventoryHealthWorkbench({
  slug,
  legalEntityId,
  ready,
  role,
  orgLoaded,
  initialPeriod = '',
  onNavigateTab,
  isGlobalPack: isGlobalPackProp,
  activeRegime: activeRegimeProp,
}: InventoryHealthWorkbenchProps) {
  const t = useTranslations('stock.health');
  const root = useTranslations();
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const contextCurrency = useOrgCurrency();

  const org = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalPackProp === undefined,
  });
  // Guard against stale cached org pack/currency during an org switch; honor explicit caller prop when supplied.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgContextReady =
    isGlobalPackProp !== undefined || (orgLoaded && org.isSuccess && orgMatchesSlug);
  const isGlobal = isGlobalPackProp ?? (orgMatchesSlug && isGlobalPack(org.data));
  const bookCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : contextCurrency;
  const provisionMinorUnits = provisionCurrencyScale(bookCurrency);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: isGlobal && ready && activeRegimeProp === undefined,
  });
  const activeIntlRegime: InternationalAccountingRegime | null =
    activeRegimeProp && isInternationalRegime(activeRegimeProp)
      ? activeRegimeProp
      : isGlobal && booksEffective.data && isInternationalRegime(booksEffective.data.regime)
        ? booksEffective.data.regime
        : null;
  const isIntlChart = activeIntlRegime !== null;
  const intlStandardLabel = activeIntlRegime
    ? ACCOUNTING_STANDARD_META[activeIntlRegime].shortLabel
    : '';
  const booksRegimeResolved =
    !isGlobal || activeRegimeProp !== undefined || booksEffective.isSuccess;
  const booksRegimePending =
    isGlobal && ready && activeRegimeProp === undefined && booksEffective.isPending;
  const booksRegimeError =
    isGlobal && ready && activeRegimeProp === undefined && booksEffective.isError;
  const showSubledgerCapital = isIntlChart || booksRegimePending || booksRegimeError;

  const periodSelectId = useId();
  const agingTableHeadingId = useId();
  const slowDeadHeadingId = useId();
  const glHeadingId = useId();
  const legalSheetId = useId();
  const provisionSheetId = useId();
  const previewHeadingId = useId();
  const targetInputId = useId();
  const noteInputId = useId();

  const slowDeadSectionRef = useRef<HTMLElement | null>(null);
  const legalTriggerRef = useRef<HTMLButtonElement | null>(null);
  const provisionTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [selectedPeriod, setSelectedPeriod] = useState(initialPeriod);
  const [agingFilter, setAgingFilter] = useState<InventorySlowDeadFilter>('all');
  const [legalDrawerOpen, setLegalDrawerOpen] = useState(false);
  const [provisionSheetOpen, setProvisionSheetOpen] = useState(false);
  const [targetProvisionInput, setTargetProvisionInput] = useState('');
  const [targetInputLocale, setTargetInputLocale] = useState<Locale>(locale);
  const localeRef = useRef<Locale>(locale);
  localeRef.current = locale;
  const [provisionNote, setProvisionNote] = useState('');
  const [submitIdempotencyKey, setSubmitIdempotencyKey] = useState(() => crypto.randomUUID());
  const [sheetCreatedProposalId, setSheetCreatedProposalId] = useState<string | null>(null);
  const [optimisticPendingProposal, setOptimisticPendingProposal] = useState<{
    id: string;
    baselineUpdatedAt: number;
  } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [exportFeedback, setExportFeedback] = useState<{
    count: number;
    truncated: boolean;
  } | null>(null);

  const activeScope = `${slug}|${legalEntityId ?? ''}|${selectedPeriod}`;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;

  const periodOptions = useMemo(() => buildInventoryPeriodOptions(), []);

  const queryInput = useMemo(
    () => ({
      ...(selectedPeriod ? { period: selectedPeriod } : {}),
      ...(legalEntityId ? { legalEntityId } : {}),
    }),
    [selectedPeriod, legalEntityId],
  );

  const live = useStreamLive();
  const workbenchQuery = useQuery<FinanceInventoryHealthOut>({
    ...orpc.financeInventoryHealth.workbench.queryOptions({ input: queryInput }),
    enabled: ready,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const data = workbenchQuery.data;
  const isEmpty = data ? isEmptyInventoryHealth(data) : false;

  const fingerprint = useMemo(() => (data ? inventoryHealthFingerprint(data) : ''), [data]);
  const ai = useAiAvailability('finance', { enabled: ready });
  const scopeMatches =
    data !== undefined &&
    (!legalEntityId || data.legalEntityId === legalEntityId) &&
    (!selectedPeriod || data.period === selectedPeriod);

  // Global orgs stay on the pack-aware deterministic fallback until the backend commentary prompt is pack-aware.
  const shouldFetchCommentary =
    !isGlobal &&
    ready &&
    ai.status === 'ready' &&
    data !== undefined &&
    !isEmpty &&
    scopeMatches &&
    fingerprint !== '';

  const commentaryBase = orpc.financeInventoryHealth.commentary.queryOptions({
    input: {
      ...queryInput,
      lang: locale,
    },
  });

  const commentaryQuery = useQuery<FinanceInventoryHealthCommentaryOut>({
    ...commentaryBase,
    queryKey: [...commentaryBase.queryKey, fingerprint] as const,
    enabled: shouldFetchCommentary,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const liveCommentary =
    shouldFetchCommentary && !commentaryQuery.isFetching && !commentaryQuery.isError
      ? commentaryQuery.data
      : undefined;
  const aiUsed = liveCommentary?.ai === 'used' && Boolean(liveCommentary.summary.trim());

  const fallbackCommentary = useMemo(
    () =>
      data && !isEmpty
        ? buildInventoryHealthFallbackCommentary(
            data,
            locale,
            t,
            bookCurrency,
            isGlobal,
            intlStandardLabel,
          )
        : '',
    [data, isEmpty, locale, t, bookCurrency, isGlobal, intlStandardLabel],
  );
  const commentaryText = aiUsed
    ? (liveCommentary?.summary.trim() ?? fallbackCommentary)
    : fallbackCommentary;

  const requestMutation = useMutation({
    mutationFn: (payload: {
      command: typeof JOURNAL_VOUCHER_COMMAND;
      idempotencyKey: string;
      input: JournalVoucherRequest;
    }) => client.inbox.request(payload),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: orpc.financeInventoryHealth.workbench.key(),
      });
      void queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() });
    },
  });
  const requestResetRef = useRef(requestMutation.reset);
  requestResetRef.current = requestMutation.reset;

  // Reset transient filters, drawers, draft inputs, and mutation state whenever org, entity, or period changes.
  useEffect(() => {
    setAgingFilter('all');
    setLegalDrawerOpen(false);
    setProvisionSheetOpen(false);
    setTargetProvisionInput('');
    setTargetInputLocale(localeRef.current);
    setProvisionNote('');
    setSubmitIdempotencyKey(crypto.randomUUID());
    setSheetCreatedProposalId(null);
    setOptimisticPendingProposal(null);
    setSubmitError(null);
    setExportFeedback(null);
    requestResetRef.current();
  }, [slug, legalEntityId, selectedPeriod]);

  // Reformat the typed target under the new locale so switching vi <-> en mid-edit never shifts separators by 1000x.
  useEffect(() => {
    if (targetInputLocale === locale) return;
    if (targetProvisionInput.trim() === '') {
      setTargetInputLocale(locale);
      return;
    }
    const normalized = normalizeProvisionTarget(targetProvisionInput, targetInputLocale, bookCurrency);
    if (normalized !== null) {
      setTargetProvisionInput(showDecimal(normalized, locale));
      setTargetInputLocale(locale);
    }
  }, [locale, targetInputLocale, targetProvisionInput, bookCurrency]);

  // Renew the per-draft idempotency key when locale, pack, or currency changes (description/memo text changes).
  useEffect(() => {
    setSubmitIdempotencyKey(crypto.randomUUID());
  }, [locale, isGlobal, bookCurrency]);

  const canCreateProvision = isAuthorizedForInventoryProvision(role, orgLoaded);
  const optimisticPendingId =
    optimisticPendingProposal !== null &&
    workbenchQuery.dataUpdatedAt <= optimisticPendingProposal.baselineUpdatedAt
      ? optimisticPendingProposal.id
      : null;
  const activePendingProposalId =
    data?.provisionHint.pendingProposalId ?? optimisticPendingId;
  const blockingReasons = useMemo(
    () => (data ? getProvisionBlockingReasons(data, activePendingProposalId) : []),
    [data, activePendingProposalId],
  );
  const canOpenProvisionSheet =
    Boolean(data) &&
    scopeMatches &&
    booksRegimeResolved &&
    !isIntlChart &&
    canCreateProvision &&
    !requestMutation.isPending &&
    blockingReasons.length === 0 &&
    activePendingProposalId === null;

  const draftResult: InventoryProvisionDraftResult | null = useMemo(() => {
    if (!data) return null;
    return buildInventoryProvisionDraft({
      asOf: data.asOf,
      legalEntityId: data.legalEntityId,
      proposalTag: data.provisionHint.proposalTag,
      existing2294Balance: data.provisionHint.existing2294Balance,
      negative2294Anomaly: data.provisionHint.prerequisites.negative2294Anomaly,
      targetProvisionText: targetProvisionInput,
      note: provisionNote,
      accounts: data.provisionHint.accounts,
      locale: targetInputLocale,
      bookCurrency,
      isGlobalPack: isGlobal,
    });
  }, [data, targetProvisionInput, targetInputLocale, provisionNote, bookCurrency, isGlobal]);

  const validBalancedDraft =
    data &&
    draftResult?.ok &&
    isBalancedProvisionDraft(draftResult, data.provisionHint.proposalTag, bookCurrency)
      ? draftResult
      : null;

  // Renew the per-draft idempotency key if background poll refreshes asOf / existing2294Balance while idle.
  // Note: ludy_kernel.idempotency_key is keyed by (org_id, actor_key, key) with 7-day retention and checks
  // request_sha256, so a per-draft random UUID protects same-attempt retries without locking out post-rejection
  // resubmissions or note/locale edits; cross-user concurrency is enforced by backend 409 DUPLICATE_PROVISION_PROPOSAL.
  const draftPayloadSignature = validBalancedDraft
    ? JSON.stringify(validBalancedDraft.request)
    : '';
  const prevPayloadSignatureRef = useRef(draftPayloadSignature);
  useEffect(() => {
    if (prevPayloadSignatureRef.current === draftPayloadSignature) return;
    prevPayloadSignatureRef.current = draftPayloadSignature;
    if (!requestMutation.isPending) {
      setSubmitIdempotencyKey(crypto.randomUUID());
    }
  }, [draftPayloadSignature, requestMutation.isPending]);

  const slowDeadBucketCounts = useMemo(() => {
    const counts = buildEmptySlowDeadCounts();
    if (!data) return counts;
    for (const sku of data.slowDeadSkus) {
      counts[sku.bucket] += 1;
    }
    return counts;
  }, [data]);

  const visibleSlowDeadSkus = useMemo(
    () => (data ? filterSlowDeadSkus(data.slowDeadSkus, agingFilter) : []),
    [data, agingFilter],
  );
  const canExportSlowDeadCsv = Boolean(
    data && scopeMatches && orgContextReady && !isEmpty && visibleSlowDeadSkus.length > 0,
  );

  const handleExportSlowDeadCsv = () => {
    if (!data || !scopeMatches || !orgContextReady || isEmpty || visibleSlowDeadSkus.length === 0) {
      return;
    }
    const csv = buildInventorySlowDeadCsv({
      data,
      rows: visibleSlowDeadSkus,
      bookCurrency,
      labels: buildInventorySlowDeadCsvLabels(t, data),
      isGlobalPack: isGlobal,
    });
    const filename = inventorySlowDeadCsvFilename(data.period, data.asOf, agingFilter, slug);
    const downloaded = downloadInventoryHealthCsv(filename, csv);
    if (!downloaded) return;
    setExportFeedback({
      count: visibleSlowDeadSkus.length,
      truncated: data.itemsTruncated || data.aging.slowDeadTruncated,
    });
  };

  const handleCloseProvisionSheet = () => {
    if (requestMutation.isPending) return;
    setProvisionSheetOpen(false);
    setSheetCreatedProposalId(null);
    setSubmitError(null);
  };

  const handleOpenProvisionSheet = (triggerEl: HTMLButtonElement | null) => {
    if (!canOpenProvisionSheet || requestMutation.isPending) return;
    setLegalDrawerOpen(false);
    provisionTriggerRef.current = triggerEl;
    setSheetCreatedProposalId(null);
    setSubmitError(null);
    setSubmitIdempotencyKey(crypto.randomUUID());
    requestMutation.reset();
    setProvisionSheetOpen(true);
  };

  const handleSubmitProvision = () => {
    if (
      !data ||
      !scopeMatches ||
      !booksRegimeResolved ||
      isIntlChart ||
      !canCreateProvision ||
      !ready ||
      requestMutation.isPending ||
      blockingReasons.length > 0 ||
      !validBalancedDraft
    ) {
      return;
    }
    const submittedScope = activeScopeRef.current;
    const baselineUpdatedAt = workbenchQuery.dataUpdatedAt;
    setSubmitError(null);
    requestMutation.mutate(
      {
        command: JOURNAL_VOUCHER_COMMAND,
        idempotencyKey: submitIdempotencyKey,
        input: validBalancedDraft.request,
      },
      {
        onSuccess: (res) => {
          if (activeScopeRef.current !== submittedScope) return;
          setSheetCreatedProposalId(res.proposalId);
          setOptimisticPendingProposal({ id: res.proposalId, baselineUpdatedAt });
          setSubmitIdempotencyKey(crypto.randomUUID());
          setSubmitError(null);
        },
        onError: (err) => {
          if (isInventoryProvisionConflictError(err)) {
            void queryClient.invalidateQueries({
              queryKey: orpc.financeInventoryHealth.workbench.key(),
            });
            void queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() });
          }
          if (activeScopeRef.current !== submittedScope) return;
          setSubmitError(errorMessage(err));
        },
      },
    );
  };

  const handleSelectSlowDeadFilter = (next: InventorySlowDeadFilter, shouldScroll = false) => {
    setAgingFilter(next);
    setExportFeedback(null);
    if (shouldScroll && typeof slowDeadSectionRef.current?.scrollIntoView === 'function') {
      slowDeadSectionRef.current.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    }
  };

  const renderStockTabAction = (tab: InventoryStockTab, label: string, testId: string) => {
    if (onNavigateTab) {
      return (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={WRAP_BUTTON_CLASS}
          onClick={() => onNavigateTab(tab)}
          data-testid={testId}
        >
          <NavIcon name="stock" className="size-3.5" />
          <span>{label}</span>
        </Button>
      );
    }
    return (
      <Link
        to="/$slug/stock"
        params={{ slug }}
        hash={tab}
        className={ACTION_LINK_CLASS}
        data-testid={testId}
      >
        <NavIcon name="stock" className="size-3.5" />
        <span>{label}</span>
      </Link>
    );
  };

  const isPending = !workbenchQuery.isError && (!ready || workbenchQuery.isPending);
  const regimeBadgeLabel = activeIntlRegime
    ? ACCOUNTING_STANDARD_META[activeIntlRegime].shortLabel
    : !isGlobal && data
      ? t(`regimeLabel.${data.regime}`)
      : null;

  return (
    <section className="space-y-6" data-testid="inventory-health-workbench">
      {/* Header & Period Picker */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {t(isGlobal ? 'intl.title' : 'title')}
            </h2>
            {data ? (
              <>
                {regimeBadgeLabel ? (
                  <Badge
                    variant="outline"
                    className={cn(WRAP_BADGE_CLASS, 'font-mono text-xs')}
                    data-testid="inventory-health-regime-badge"
                  >
                    {regimeBadgeLabel}
                  </Badge>
                ) : null}
                <Badge variant="secondary" className={WRAP_BADGE_CLASS}>
                  {t(`costingMethod.${data.costingMethod}`)}
                </Badge>
              </>
            ) : null}
          </div>
          <p className="text-sm text-muted-foreground">
            {t(isGlobal ? 'intl.subtitle' : 'subtitle')}
          </p>
          {data ? (
            <p className="text-xs text-subtle-foreground" data-testid="inventory-health-period-meta">
              {t('asOfMeta', {
                asOf: formatDate(data.asOf, locale),
                from: formatDate(data.from, locale),
                to: formatDate(data.flowTo, locale),
              })}
            </p>
          ) : null}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <label
            htmlFor={periodSelectId}
            className="text-xs font-medium whitespace-nowrap text-muted-foreground"
          >
            {t('periodLabel')}
          </label>
          <NativeSelect
            id={periodSelectId}
            value={selectedPeriod}
            onChange={(e) => setSelectedPeriod(e.target.value)}
            className="min-h-11 w-48 max-w-full text-xs"
            data-testid="inventory-health-period-select"
          >
            {periodOptions.map((opt) => (
              <NativeSelectOption key={opt.key} value={opt.value}>
                {t(`periodOptions.${opt.key}`, { period: opt.periodLabel })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      {isPending ? (
        <div className="space-y-4" aria-busy="true" data-testid="inventory-health-loading">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }, (_, idx) => (
              <Skeleton key={idx} className="h-28 w-full rounded-xl" />
            ))}
          </div>
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-56 w-full rounded-xl" />
        </div>
      ) : workbenchQuery.isError ? (
        <LoadError
          error={workbenchQuery.error}
          refetch={workbenchQuery.refetch}
          isFetching={workbenchQuery.isFetching}
        />
      ) : !data || isEmpty ? (
        <div data-testid="inventory-health-empty">
          <Empty
            title={t(isGlobal ? 'intl.emptyTitle' : 'emptyTitle')}
            hint={t(isGlobal ? 'intl.emptyHint' : 'emptyHint')}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {onNavigateTab ? (
                  <Button
                    type="button"
                    variant="default"
                    className={WRAP_BUTTON_CLASS}
                    onClick={() => onNavigateTab('inventory')}
                    data-testid="inventory-health-empty-items"
                  >
                    <NavIcon name="stock" className="size-4" />
                    <span>{t('emptyActions.stockItems')}</span>
                  </Button>
                ) : (
                  <Link
                    to="/$slug/stock"
                    params={{ slug }}
                    hash="inventory"
                    className={cn(buttonVariants({ variant: 'default' }), WRAP_BUTTON_CLASS)}
                    data-testid="inventory-health-empty-items"
                  >
                    <NavIcon name="stock" className="size-4" />
                    <span>{t('emptyActions.stockItems')}</span>
                  </Link>
                )}
                <Link
                  to="/$slug/documents"
                  params={{ slug }}
                  className={cn(buttonVariants({ variant: 'outline' }), WRAP_BUTTON_CLASS)}
                  data-testid="inventory-health-empty-documents"
                >
                  <NavIcon name="documents" className="size-4" />
                  <span>{t('emptyActions.purchaseDocuments')}</span>
                </Link>
              </div>
            }
          />
        </div>
      ) : (
        <div className="space-y-6">
          {data.itemsTruncated && (
            <Alert
              className="border-warning/40 bg-warning/10 text-foreground"
              data-testid="inventory-health-items-truncated-warning"
            >
              <AlertTitle>{t('itemsTruncatedTitle')}</AlertTitle>
              <AlertDescription className="text-foreground">
                {t(isGlobal ? 'intl.itemsTruncatedBody' : 'itemsTruncatedBody', {
                  count: String(data.itemsScanned),
                })}
              </AlertDescription>
            </Alert>
          )}

          {/* 1. KPI Strip */}
          <div
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
            data-testid="inventory-health-kpi-strip"
          >
            {/* Tổng vốn HTK (152-156) */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="inventory-health-kpi-capital">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(isGlobal ? 'intl.kpi.totalCapital' : 'kpi.totalCapital')}
                </span>
                <InfoPopover
                  label={t(isGlobal ? 'intl.kpi.totalCapital' : 'kpi.totalCapital')}
                  title={t(isGlobal ? 'intl.kpi.totalCapital' : 'kpi.totalCapital')}
                >
                  <p>
                    {t(
                      showSubledgerCapital
                        ? 'intl.kpi.subledgerCapitalInfo'
                        : isGlobal
                          ? 'intl.kpi.totalCapitalInfo'
                          : 'kpi.totalCapitalInfo',
                    )}
                  </p>
                </InfoPopover>
              </div>
              <p className="text-xl font-semibold text-foreground">
                <MoneyText>
                  {formatMoney(
                    showSubledgerCapital ? data.aging.positiveStockValue : data.gl.glInventoryGross,
                    locale,
                    bookCurrency,
                  )}
                </MoneyText>
              </p>
              <p className="text-xs text-subtle-foreground">
                {showSubledgerCapital
                  ? t('intl.kpi.subledgerCapitalSub', {
                      skus: String(data.aging.positiveSkuCount),
                    })
                  : t('kpi.netCarryingSub', {
                      net: formatMoney(data.gl.glInventoryNet, locale, bookCurrency),
                      skus: String(data.aging.positiveSkuCount),
                    })}
              </p>
            </Card>

            {/* Hàng chậm luân chuyển >= 60d / Tồn chết >= 180d */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="inventory-health-kpi-slow-dead">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">{t('kpi.slowDead')}</span>
                <InfoPopover label={t('kpi.slowDead')} title={t('kpi.slowDead')}>
                  <p>{t('kpi.slowDeadInfo')}</p>
                </InfoPopover>
              </div>
              <p
                className={cn(
                  'text-xl font-semibold',
                  !isZeroMoney(data.aging.dead180PlusValue)
                    ? 'text-destructive'
                    : !isZeroMoney(data.aging.slowDeadTotalValue)
                      ? 'text-warning'
                      : 'text-foreground',
                )}
              >
                <MoneyText>{formatMoney(data.aging.slowDeadTotalValue, locale, bookCurrency)}</MoneyText>
              </p>
              <p className="text-xs text-subtle-foreground">
                {t('kpi.slowDeadSub', {
                  count: String(data.aging.slowDeadTotalCount),
                  dead: formatMoney(data.aging.dead180PlusValue, locale, bookCurrency),
                })}
              </p>
            </Card>

            {/* Ngày tồn kho (DIO) */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="inventory-health-kpi-dio">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">{t('kpi.dio')}</span>
                <InfoPopover label={t('kpi.dio')} title={t('kpi.dio')}>
                  <p>{t(isGlobal ? 'intl.kpi.dioInfo' : 'kpi.dioInfo')}</p>
                </InfoPopover>
              </div>
              {booksRegimePending ? (
                <div className="space-y-2" aria-busy="true">
                  <Skeleton className="h-7 w-28 rounded-md" />
                  <p className="text-xs text-subtle-foreground">{t('intl.kpi.regimePendingHint')}</p>
                </div>
              ) : booksRegimeError ? (
                <>
                  <p className="text-xl font-semibold tabular-nums text-muted-foreground">
                    {t('kpi.noData')}
                  </p>
                  <p className="text-xs text-subtle-foreground">{t('intl.kpi.regimeErrorHint')}</p>
                </>
              ) : (
                <>
                  <p className="text-xl font-semibold tabular-nums text-foreground">
                    {isIntlChart
                      ? t('intl.unsupportedShort', { standard: intlStandardLabel })
                      : data.gl.dioDays !== null
                        ? t('kpi.daysValue', { days: formatDecimal(data.gl.dioDays, locale, 1) })
                        : t('kpi.noData')}
                  </p>
                  <p className="text-xs text-subtle-foreground">
                    {isIntlChart
                      ? t('intl.kpi.dioUnsupportedHint', { standard: intlStandardLabel })
                      : data.gl.dioDays !== null
                        ? t(isGlobal ? 'intl.kpi.dioBasis' : 'kpi.dioBasis', {
                            cogs: formatMoney(data.gl.periodCogs, locale, bookCurrency),
                            days: String(data.gl.periodDays),
                          })
                        : t(isGlobal ? 'intl.kpi.dioNoDataHint' : 'kpi.dioNoDataHint')}
                  </p>
                </>
              )}
            </Card>

            {/* Trạng thái giá vốn TK 632 & Dự phòng TK 2294 */}
            <Card className="flex flex-col justify-between gap-2 p-4" data-testid="inventory-health-kpi-cogs-provision">
              <div className="flex items-start justify-between gap-1">
                <span className="text-xs font-medium text-muted-foreground">
                  {t(isGlobal ? 'intl.kpi.cogsAndProvision' : 'kpi.cogsAndProvision')}
                </span>
                <InfoPopover
                  label={t(isGlobal ? 'intl.kpi.cogsAndProvision' : 'kpi.cogsAndProvision')}
                  title={t(isGlobal ? 'intl.kpi.cogsAndProvision' : 'kpi.cogsAndProvision')}
                >
                  <p>{t(isGlobal ? 'intl.kpi.cogsAndProvisionInfo' : 'kpi.cogsAndProvisionInfo')}</p>
                </InfoPopover>
              </div>
              {booksRegimePending ? (
                <div className="space-y-2" aria-busy="true">
                  <Skeleton className="h-6 w-28 rounded-md" />
                  <p className="text-xs text-subtle-foreground">{t('intl.kpi.regimePendingHint')}</p>
                </div>
              ) : booksRegimeError ? (
                <>
                  <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                    {t('kpi.noData')}
                  </Badge>
                  <p className="text-xs text-subtle-foreground">{t('intl.kpi.regimeErrorHint')}</p>
                </>
              ) : isIntlChart ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className={WRAP_BADGE_CLASS}
                      data-testid="inventory-health-cogs-status-badge"
                    >
                      {t('intl.unsupportedBadge', { standard: intlStandardLabel })}
                    </Badge>
                  </div>
                  <p className="text-xs text-subtle-foreground">
                    {t('intl.kpi.cogsUnsupportedSub', { standard: intlStandardLabel })}
                  </p>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant={cogsStatusVariant(data.cogsHealth.status)}
                      className={WRAP_BADGE_CLASS}
                      data-testid="inventory-health-cogs-status-badge"
                    >
                      {t(`cogsStatus.${data.cogsHealth.status}`)}
                    </Badge>
                    {data.gl.negative2294Anomaly && (
                      <Badge variant="destructive" className={WRAP_BADGE_CLASS}>
                        {t(isGlobal ? 'intl.kpi.negativeProvisionBadge' : 'kpi.negative2294Badge')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-subtle-foreground">
                    {t(isGlobal ? 'intl.kpi.provisionBalanceSub' : 'kpi.provisionBalanceSub', {
                      amount: formatMoney(data.gl.existingProvision2294, locale, bookCurrency),
                    })}
                    {' · '}
                    {data.cogsHealth.lastClosedMonth
                      ? t('kpi.lastClosedSub', { month: data.cogsHealth.lastClosedMonth })
                      : t('kpi.neverClosedSub')}
                  </p>
                </>
              )}
            </Card>
          </div>

          {/* 2. Autonomous Ly PII-free Commentary Card (DESIGN.md 1.1 / #1210: zero "Hỏi Ly" chat controls) */}
          {booksRegimePending ? (
            <Skeleton
              className="h-24 w-full rounded-xl"
              aria-busy="true"
              data-testid="inventory-health-commentary-loading"
            />
          ) : booksRegimeError ? null : (
            <ProposalSurface
              as="section"
              proposed={aiUsed}
              aria-live="polite"
              data-testid="inventory-health-ly-commentary"
              data-ai-mode={aiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={t('commentary.title')}
                titleAs="h3"
                badgeLabel={aiUsed ? t('commentary.aiBadge') : t('commentary.fallbackBadge')}
                badgeVariant={aiUsed ? 'proposal' : 'secondary'}
                source={
                  aiUsed
                    ? t(isGlobal ? 'intl.commentary.aiSource' : 'commentary.aiSource')
                    : t('commentary.fallbackSource')
                }
                tag={aiUsed ? 'ai' : 'rule'}
              />
              <p
                className="mt-2 text-sm leading-relaxed text-foreground"
                data-testid="inventory-health-ly-commentary-text"
              >
                {commentaryText}
              </p>
            </ProposalSurface>
          )}

          {/* 3. 4-Bucket Aging CSS Bar + Summary */}
          <Card className="p-4 space-y-4" data-testid="inventory-health-aging-card">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-0.5">
                <h3 id={agingTableHeadingId} className="text-sm font-semibold text-foreground">
                  {t('aging.sectionTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">{t('aging.sectionSubtitle')}</p>
              </div>
              <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                {t('aging.positiveStockTotal', {
                  amount: formatMoney(data.aging.positiveStockValue, locale, bookCurrency),
                  count: String(data.aging.positiveSkuCount),
                })}
              </Badge>
            </div>

            {!isZeroMoney(data.aging.positiveStockValue) ? (
              <div
                className="flex h-3 w-full overflow-hidden rounded-full bg-muted"
                aria-hidden="true"
                data-testid="inventory-health-aging-bar"
              >
                {FOUR_AGING_BUCKETS.map((bucketKey) => {
                  const pct = clampAgingBarPct(data.aging.buckets[bucketKey].sharePct);
                  if (pct <= 0) return null;
                  return (
                    <div
                      key={bucketKey}
                      className={cn(
                        'h-full transition-all motion-reduce:transition-none',
                        AGING_BAR_CLASS[bucketKey],
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  );
                })}
              </div>
            ) : null}

            <div
              tabIndex={0}
              role="region"
              aria-labelledby={agingTableHeadingId}
              className="max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Table container={{ className: 'overflow-visible' }}>
                <caption className="sr-only">{t('aging.caption')}</caption>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">{t('aging.colBucket')}</TableHead>
                    <TableHead scope="col" className="hidden sm:table-cell sm:w-32">
                      {t('aging.colBar')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('aging.colSkus')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('aging.colValue')}
                    </TableHead>
                    <TableHead scope="col" className="text-right">
                      {t('aging.colShare')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {FOUR_AGING_BUCKETS.map((bucketKey) => {
                    const bucket = data.aging.buckets[bucketKey];
                    const barWidth = clampAgingBarPct(bucket.sharePct);
                    const isSlowBucket = bucketKey !== 'active_0_59';
                    return (
                      <TableRow key={bucketKey} data-testid={`inventory-health-aging-row-${bucketKey}`}>
                        <TableCell className="font-medium text-foreground">
                          <span className="inline-flex items-center gap-2">
                            <span
                              className={cn('size-2.5 shrink-0 rounded-full', AGING_BAR_CLASS[bucketKey])}
                              aria-hidden="true"
                            />
                            {isSlowBucket && bucket.skuCount > 0 ? (
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded-sm py-2 text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() => handleSelectSlowDeadFilter(bucketKey, true)}
                              >
                                {t(`aging.buckets.${bucketKey}`)}
                              </button>
                            ) : (
                              <span>{t(`aging.buckets.${bucketKey}`)}</span>
                            )}
                          </span>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          <div className="h-2 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                            <div
                              className={cn('h-full rounded-full', AGING_BAR_CLASS[bucketKey])}
                              style={{ width: `${barWidth}%` }}
                            />
                          </div>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-foreground">
                          {bucket.skuCount}
                        </TableCell>
                        <TableCell className="text-right">
                          <MoneyText>{formatMoney(bucket.closingValue, locale, bookCurrency)}</MoneyText>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-muted-foreground">
                          {formatDecimal(bucket.sharePct, locale, 1)}%
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {(data.aging.buckets.unknown_age.skuCount > 0 || data.aging.neverSoldCount > 0) && (
              <dl
                className="space-y-1.5 rounded-lg border border-border bg-muted/25 p-3 text-xs"
                data-testid="inventory-health-aging-disclosures"
              >
                {data.aging.neverSoldCount > 0 && (
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('aging.neverSoldDisclosure', { count: String(data.aging.neverSoldCount) })}
                    </dt>
                    <dd className="font-medium text-foreground">
                      <MoneyText>{formatMoney(data.aging.neverSoldValue, locale, bookCurrency)}</MoneyText>
                    </dd>
                  </div>
                )}
                {data.aging.buckets.unknown_age.skuCount > 0 && (
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <dt className="text-muted-foreground">
                      {t('aging.unknownAgeDisclosure', {
                        count: String(data.aging.buckets.unknown_age.skuCount),
                      })}
                    </dt>
                    <dd className="font-medium text-foreground">
                      <MoneyText>
                        {formatMoney(data.aging.buckets.unknown_age.closingValue, locale, bookCurrency)}
                      </MoneyText>
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </Card>

          {/* 4. Filterable Slow / Dead Stock Table */}
          <section
            ref={slowDeadSectionRef}
            className="space-y-3"
            data-testid="inventory-health-slow-dead-section"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 id={slowDeadHeadingId} className="text-sm font-semibold text-foreground">
                  {t('slowDeadTable.sectionTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">{t('slowDeadTable.sectionSubtitle')}</p>
              </div>
              <div className="flex max-w-full flex-wrap items-center gap-2">
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label={t('slowDeadTable.filterLabel')}
                  data-testid="inventory-health-aging-filter"
                >
                  {(
                    [
                      {
                        key: 'all' as const,
                        count: data.slowDeadSkus.length,
                        label: t('slowDeadTable.filters.all', {
                          count: String(data.slowDeadSkus.length),
                        }),
                      },
                      {
                        key: 'slow_60_89' as const,
                        count: slowDeadBucketCounts.slow_60_89,
                        label: t('slowDeadTable.filters.slow_60_89', {
                          count: String(slowDeadBucketCounts.slow_60_89),
                        }),
                      },
                      {
                        key: 'stagnant_90_179' as const,
                        count: slowDeadBucketCounts.stagnant_90_179,
                        label: t('slowDeadTable.filters.stagnant_90_179', {
                          count: String(slowDeadBucketCounts.stagnant_90_179),
                        }),
                      },
                      {
                        key: 'dead_180_plus' as const,
                        count: slowDeadBucketCounts.dead_180_plus,
                        label: t('slowDeadTable.filters.dead_180_plus', {
                          count: String(slowDeadBucketCounts.dead_180_plus),
                        }),
                      },
                    ] as const
                  ).map((item) => {
                    const active = agingFilter === item.key;
                    return (
                      <Button
                        key={item.key}
                        type="button"
                        size="sm"
                        variant={active ? 'default' : 'outline'}
                        aria-pressed={active}
                        disabled={!active && item.count === 0}
                        className={WRAP_BUTTON_CLASS}
                        onClick={() => handleSelectSlowDeadFilter(item.key)}
                        data-testid={`inventory-health-filter-${item.key}`}
                      >
                        {item.label}
                      </Button>
                    );
                  })}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(WRAP_BUTTON_CLASS, 'gap-1.5 px-3 text-xs')}
                  disabled={!canExportSlowDeadCsv}
                  onClick={handleExportSlowDeadCsv}
                  data-testid="inventory-health-export-csv"
                >
                  <ProjectIcon name="download" className="size-3.5 shrink-0" />
                  <span>{t('export.slowDeadButton')}</span>
                </Button>
              </div>
            </div>

            <div
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className={exportFeedback ? 'text-xs text-muted-foreground' : 'sr-only'}
              data-testid="inventory-health-export-status"
            >
              {exportFeedback
                ? t(
                    exportFeedback.truncated
                      ? 'export.exportedTruncatedStatus'
                      : 'export.exportedStatus',
                    { count: String(exportFeedback.count) },
                  )
                : ''}
            </div>

            {data.aging.slowDeadTruncated && (
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="inventory-health-slow-dead-truncated"
              >
                <AlertDescription className="text-xs text-foreground">
                  {t('slowDeadTable.truncatedNotice', {
                    returned: String(data.aging.slowDeadReturnedCount),
                    total: String(data.aging.slowDeadTotalCount),
                  })}
                </AlertDescription>
              </Alert>
            )}

            {visibleSlowDeadSkus.length === 0 ? (
              <Card className="p-4" data-testid="inventory-health-slow-dead-empty">
                <p className="text-sm font-medium text-foreground">
                  {data.slowDeadSkus.length === 0
                    ? t('slowDeadTable.emptyAllTitle')
                    : t('slowDeadTable.emptyFilteredTitle')}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {data.slowDeadSkus.length === 0
                    ? t('slowDeadTable.emptyAllHint')
                    : t('slowDeadTable.emptyFilteredHint')}
                </p>
              </Card>
            ) : (
              <Card className="overflow-hidden">
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby={slowDeadHeadingId}
                  className="max-w-full overflow-x-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Table
                    container={{ className: 'overflow-visible' }}
                    data-testid="inventory-health-slow-dead-table"
                  >
                    <caption className="sr-only">{t('slowDeadTable.caption')}</caption>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">{t('slowDeadTable.colItem')}</TableHead>
                        <TableHead scope="col">{t('slowDeadTable.colBucket')}</TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('slowDeadTable.colDaysIdle')}
                        </TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('slowDeadTable.colQty')}
                        </TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('slowDeadTable.colValue')}
                        </TableHead>
                        <TableHead scope="col">{t('slowDeadTable.colLastActivity')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleSlowDeadSkus.map((sku) => (
                        <TableRow
                          key={sku.itemId}
                          data-testid={`inventory-health-slow-row-${sku.code}`}
                        >
                          <TableCell className="min-w-44 align-top whitespace-normal">
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono text-xs font-semibold text-foreground">
                                  {sku.code}
                                </span>
                                {(!isGlobal || !VN_STOCK_ACCOUNT_CODES.has(sku.stockAccount)) && (
                                  <Badge variant="outline" className="font-mono text-xs">
                                    {isGlobal ? sku.stockAccount : `TK ${sku.stockAccount}`}
                                  </Badge>
                                )}
                                {sku.neverSold && (
                                  <Badge variant="secondary" className={WRAP_BADGE_CLASS}>
                                    {t('slowDeadTable.neverSoldBadge')}
                                  </Badge>
                                )}
                              </div>
                              <p className="break-words text-sm text-foreground">{sku.name}</p>
                            </div>
                          </TableCell>
                          <TableCell className="align-top">
                            <Badge
                              variant={bucketBadgeVariant(sku.bucket)}
                              className={WRAP_BADGE_CLASS}
                            >
                              {t(`aging.buckets.${sku.bucket}`)}
                            </Badge>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-right align-top tabular-nums font-medium text-foreground">
                            {t('kpi.daysValue', { days: String(sku.daysIdle) })}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-right align-top tabular-nums text-foreground">
                            {formatDecimal(sku.closingQuantity, locale, 4)} {sku.unit}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-right align-top">
                            <div className="font-semibold text-foreground">
                              <MoneyText>{formatMoney(sku.closingValue, locale, bookCurrency)}</MoneyText>
                            </div>
                            {sku.unitCost !== null ? (
                              <div className="text-xs text-muted-foreground tabular-nums">
                                {t('slowDeadTable.unitCostSub', {
                                  amount: formatMoney(sku.unitCost, locale, bookCurrency),
                                })}
                              </div>
                            ) : null}
                          </TableCell>
                          <TableCell className="whitespace-nowrap align-top text-xs text-muted-foreground tabular-nums">
                            {sku.lastOutDate
                              ? t('slowDeadTable.lastOutLabel', {
                                  date: formatDate(sku.lastOutDate, locale),
                                })
                              : sku.lastInDate
                                ? t('slowDeadTable.lastInLabel', {
                                    date: formatDate(sku.lastInDate, locale),
                                  })
                                : t('slowDeadTable.noMoveDate')}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </Card>
            )}
          </section>

          {/* 5. COGS Valuation Health & GL Reconciliation (gated while regime resolves, on error, or on international COA) */}
          {booksRegimePending ? (
            <div
              className="space-y-4"
              aria-busy="true"
              data-testid="inventory-health-regime-loading"
            >
              <Skeleton className="h-44 w-full rounded-xl" />
              <Skeleton className="h-32 w-full rounded-xl" />
            </div>
          ) : booksRegimeError ? (
            <div data-testid="inventory-health-regime-error">
              <LoadError
                error={booksEffective.error}
                refetch={booksEffective.refetch}
                isFetching={booksEffective.isFetching}
              />
            </div>
          ) : isIntlChart ? (
            <div className="space-y-4">
              {(data.cogsHealth.negativeStockCount > 0 || data.cogsHealth.unpricedCount > 0) && (
                <Card className="p-4 space-y-3" data-testid="inventory-health-intl-stock-blockers">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <h3 className="text-sm font-semibold text-foreground">
                        {t('intl.cogs.sectionTitle')}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {t('intl.cogs.sectionSubtitle')}
                      </p>
                    </div>
                    <Badge variant="destructive" className={WRAP_BADGE_CLASS}>
                      {t('cogsStatus.critical')}
                    </Badge>
                  </div>
                  {data.cogsHealth.negativeStockCount > 0 && (
                    <Alert
                      className="border-destructive/40 bg-destructive/10 text-foreground"
                      data-testid="inventory-health-negative-stock-alert"
                    >
                      <AlertTitle>
                        {t('cogs.negativeTitle', {
                          count: String(data.cogsHealth.negativeStockCount),
                        })}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>
                          {t('intl.cogs.negativeBody', {
                            understated: formatMoney(
                              data.cogsHealth.totalEstimatedUnderstatedCogsVnd,
                              locale,
                              bookCurrency,
                            ),
                          })}
                        </p>
                        {data.negativeStockSkus.length > 0 && (
                          <ul className="space-y-1.5">
                            {data.negativeStockSkus.map((sku) => (
                              <li
                                key={sku.itemId}
                                className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-destructive/20 bg-background/80 px-2.5 py-1.5"
                                data-testid={`inventory-health-negative-sku-${sku.code}`}
                              >
                                <span className="min-w-0 break-words font-medium">
                                  <span className="font-mono">{sku.code}</span> · {sku.name} (
                                  {formatDecimal(sku.closingQuantity, locale, 4)} {sku.unit})
                                </span>
                                <span className="shrink-0 text-destructive">
                                  <MoneyText>
                                    {formatMoney(
                                      sku.estimatedUnderstatedCogsVnd,
                                      locale,
                                      bookCurrency,
                                    )}
                                  </MoneyText>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            to="/$slug/documents"
                            params={{ slug }}
                            className={ACTION_LINK_CLASS}
                            data-testid="inventory-health-fix-negative-purchase"
                          >
                            <NavIcon name="documents" className="size-3.5" />
                            <span>{t('cogs.actions.recordPurchase')}</span>
                          </Link>
                          {renderStockTabAction(
                            'inventory',
                            t('cogs.actions.stockCountOrItems'),
                            'inventory-health-fix-negative-stock',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}
                  {data.cogsHealth.unpricedCount > 0 && (
                    <Alert
                      className="border-destructive/40 bg-destructive/10 text-foreground"
                      data-testid="inventory-health-unpriced-alert"
                    >
                      <AlertTitle>
                        {t('cogs.unpricedTitle', {
                          count: String(data.cogsHealth.unpricedCount),
                        })}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>{t('cogs.unpricedBody')}</p>
                        {data.unpricedSkus.length > 0 && (
                          <ul className="space-y-1.5">
                            {data.unpricedSkus.map((sku) => (
                              <li
                                key={sku.itemId}
                                className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-destructive/20 bg-background/80 px-2.5 py-1.5"
                                data-testid={`inventory-health-unpriced-sku-${sku.code}`}
                              >
                                <span className="min-w-0 break-words font-medium">
                                  <span className="font-mono">{sku.code}</span> · {sku.name}
                                </span>
                                <span className="shrink-0 tabular-nums text-muted-foreground">
                                  {t('cogs.unpricedOutQty', {
                                    qty: formatDecimal(sku.outQuantity, locale, 4),
                                    unit: sku.unit,
                                  })}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            to="/$slug/documents"
                            params={{ slug }}
                            className={ACTION_LINK_CLASS}
                          >
                            <NavIcon name="documents" className="size-3.5" />
                            <span>{t('cogs.actions.recordPurchase')}</span>
                          </Link>
                          {renderStockTabAction(
                            'movements',
                            t('cogs.actions.openingStock'),
                            'inventory-health-fix-unpriced-opening',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}
                </Card>
              )}
              <Card className="p-4 space-y-3" data-testid="inventory-health-intl-gl-unsupported">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('intl.glUnsupportedTitle', { standard: intlStandardLabel })}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t('intl.glUnsupportedBody', { standard: intlStandardLabel })}
                    </p>
                  </div>
                  <Badge variant="outline" className={WRAP_BADGE_CLASS}>
                    {t('intl.unsupportedBadge', { standard: intlStandardLabel })}
                  </Badge>
                </div>
              </Card>
            </div>
          ) : (
            <section
              className="grid grid-cols-1 gap-4 xl:grid-cols-2"
              data-testid="inventory-health-cogs-gl-section"
            >
            {/* COGS Valuation Health Card */}
            <Card className="p-4 space-y-4" data-testid="inventory-health-cogs-card">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t(isGlobal ? 'intl.cogs.sectionTitle' : 'cogs.sectionTitle')}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t(isGlobal ? 'intl.cogs.sectionSubtitle' : 'cogs.sectionSubtitle')}
                  </p>
                </div>
                <Badge
                  variant={cogsStatusVariant(data.cogsHealth.status)}
                  className={WRAP_BADGE_CLASS}
                >
                  {t(`cogsStatus.${data.cogsHealth.status}`)}
                </Badge>
              </div>

              {data.cogsHealth.status === 'healthy' ? (
                <div
                  role="status"
                  className="rounded-lg border border-success/30 bg-success/10 p-3 text-xs text-foreground"
                  data-testid="inventory-health-cogs-healthy"
                >
                  <p className="font-medium text-success">
                    {t(isGlobal ? 'intl.cogs.healthyTitle' : 'cogs.healthyTitle')}
                  </p>
                  <p className="mt-1 text-muted-foreground">{t('cogs.healthyHint')}</p>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Negative-stock SKUs (blocksStockClose) */}
                  {data.cogsHealth.negativeStockCount > 0 && (
                    <Alert
                      className="border-destructive/40 bg-destructive/10 text-foreground"
                      data-testid="inventory-health-negative-stock-alert"
                    >
                      <AlertTitle>
                        {t('cogs.negativeTitle', {
                          count: String(data.cogsHealth.negativeStockCount),
                        })}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>
                          {t(isGlobal ? 'intl.cogs.negativeBody' : 'cogs.negativeBody', {
                            understated: formatMoney(
                              data.cogsHealth.totalEstimatedUnderstatedCogsVnd,
                              locale,
                              bookCurrency,
                            ),
                          })}
                        </p>
                        {data.negativeStockSkus.length > 0 && (
                          <ul className="space-y-1.5">
                            {data.negativeStockSkus.map((sku) => (
                              <li
                                key={sku.itemId}
                                className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-destructive/20 bg-background/80 px-2.5 py-1.5"
                                data-testid={`inventory-health-negative-sku-${sku.code}`}
                              >
                                <span className="min-w-0 break-words font-medium">
                                  <span className="font-mono">{sku.code}</span> · {sku.name} (
                                  {formatDecimal(sku.closingQuantity, locale, 4)} {sku.unit})
                                </span>
                                <span className="shrink-0 text-destructive">
                                  <MoneyText>
                                    {formatMoney(sku.estimatedUnderstatedCogsVnd, locale, bookCurrency)}
                                  </MoneyText>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {data.cogsHealth.negativeStockTruncated && (
                          <p className="text-muted-foreground">
                            {t('cogs.listTruncated', {
                              returned: String(data.cogsHealth.negativeStockReturnedCount),
                              total: String(data.cogsHealth.negativeStockCount),
                            })}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            to="/$slug/documents"
                            params={{ slug }}
                            className={ACTION_LINK_CLASS}
                            data-testid="inventory-health-fix-negative-purchase"
                          >
                            <NavIcon name="documents" className="size-3.5" />
                            <span>{t('cogs.actions.recordPurchase')}</span>
                          </Link>
                          {renderStockTabAction(
                            'inventory',
                            t('cogs.actions.stockCountOrItems'),
                            'inventory-health-fix-negative-stock',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Unpriced outward moves (blocksStockClose) */}
                  {data.cogsHealth.unpricedCount > 0 && (
                    <Alert
                      className="border-destructive/40 bg-destructive/10 text-foreground"
                      data-testid="inventory-health-unpriced-alert"
                    >
                      <AlertTitle>
                        {t('cogs.unpricedTitle', {
                          count: String(data.cogsHealth.unpricedCount),
                        })}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>{t('cogs.unpricedBody')}</p>
                        {data.unpricedSkus.length > 0 && (
                          <ul className="space-y-1.5">
                            {data.unpricedSkus.map((sku) => (
                              <li
                                key={sku.itemId}
                                className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-destructive/20 bg-background/80 px-2.5 py-1.5"
                                data-testid={`inventory-health-unpriced-sku-${sku.code}`}
                              >
                                <span className="min-w-0 break-words font-medium">
                                  <span className="font-mono">{sku.code}</span> · {sku.name}
                                </span>
                                <span className="shrink-0 tabular-nums text-muted-foreground">
                                  {t('cogs.unpricedOutQty', {
                                    qty: formatDecimal(sku.outQuantity, locale, 4),
                                    unit: sku.unit,
                                  })}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {data.cogsHealth.unpricedTruncated && (
                          <p className="text-muted-foreground">
                            {t('cogs.listTruncated', {
                              returned: String(data.cogsHealth.unpricedReturnedCount),
                              total: String(data.cogsHealth.unpricedCount),
                            })}
                          </p>
                        )}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            to="/$slug/documents"
                            params={{ slug }}
                            className={ACTION_LINK_CLASS}
                          >
                            <NavIcon name="documents" className="size-3.5" />
                            <span>{t('cogs.actions.recordPurchase')}</span>
                          </Link>
                          {renderStockTabAction(
                            'movements',
                            t('cogs.actions.openingStock'),
                            'inventory-health-fix-unpriced-opening',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Unclosed prior stock periods */}
                  {data.cogsHealth.unclosedMonths.length > 0 && (
                    <Alert
                      className="border-warning/40 bg-warning/10 text-foreground"
                      data-testid="inventory-health-unclosed-periods-alert"
                    >
                      <AlertTitle>
                        {t('cogs.unclosedTitle', {
                          count: String(data.cogsHealth.unclosedMonths.length),
                        })}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>
                          {t(isGlobal ? 'intl.cogs.unclosedBody' : 'cogs.unclosedBody', {
                            months: data.cogsHealth.unclosedMonths.join(', '),
                            amount: formatMoney(
                              data.cogsHealth.unpostedProvisionalCogsVnd,
                              locale,
                              bookCurrency,
                            ),
                          })}
                        </p>
                        <div className="flex flex-wrap gap-2 pt-1">
                          {renderStockTabAction(
                            'inventory',
                            t('cogs.actions.closeStockPeriod'),
                            'inventory-health-fix-close-stock',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* TK 1381 waiting shortage */}
                  {data.provisionHint.prerequisites.hasWaitingShortage1381 && (
                    <Alert
                      className="border-warning/40 bg-warning/10 text-foreground"
                      data-testid="inventory-health-shortage-1381-alert"
                    >
                      <AlertTitle>
                        {t(isGlobal ? 'intl.cogs.shortageTitle' : 'cogs.shortage1381Title')}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>
                          {t(isGlobal ? 'intl.cogs.shortageBody' : 'cogs.shortage1381Body', {
                            amount: formatMoney(data.gl.waitingShortage1381, locale, bookCurrency),
                          })}
                        </p>
                        <div className="flex flex-wrap gap-2 pt-1">
                          {renderStockTabAction(
                            'inventory',
                            t('cogs.actions.stockCountOrItems'),
                            'inventory-health-fix-1381-stock',
                          )}
                          <Link
                            to="/$slug/journal"
                            params={{ slug }}
                            className={ACTION_LINK_CLASS}
                          >
                            <NavIcon name="journal" className="size-3.5" />
                            <span>{t('cogs.actions.openJournal')}</span>
                          </Link>
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* GL 156 vs stock sub-ledger mismatch alert */}
                  {data.gl.glSubledgerMismatch && (
                    <Alert
                      className="border-warning/40 bg-warning/10 text-foreground"
                      data-testid="inventory-health-cogs-gl-gap-alert"
                    >
                      <AlertTitle>
                        {t(isGlobal ? 'intl.cogs.glGapTitle' : 'cogs.glGapTitle')}
                      </AlertTitle>
                      <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                        <p>
                          {t(isGlobal ? 'intl.cogs.glGapBody' : 'cogs.glGapBody', {
                            gap: formatMoney(data.gl.reconciliationGap156, locale, bookCurrency),
                          })}
                        </p>
                        <div className="flex flex-wrap gap-2 pt-1">
                          <Link
                            to="/$slug/ledger"
                            params={{ slug }}
                            search={
                              isGlobal
                                ? { report: 'generalLedger', period: data.period }
                                : { report: 'generalLedger', account: '156', period: data.period }
                            }
                            className={ACTION_LINK_CLASS}
                            data-testid="inventory-health-cogs-open-ledger-156"
                          >
                            <NavIcon name="ledger" className="size-3.5" />
                            <span>{t(isGlobal ? 'intl.gl.actions.openLedger' : 'gl.actions.openLedger')}</span>
                          </Link>
                          {renderStockTabAction(
                            'inventory',
                            t('cogs.actions.closeStockPeriod'),
                            'inventory-health-cogs-gap-close-stock',
                          )}
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
              )}
            </Card>

            {/* GL 152-156 Breakdown & Sub-ledger Tie-out Card */}
            <Card className="p-4 space-y-4" data-testid="inventory-health-gl-reconciliation">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <h3 id={glHeadingId} className="text-sm font-semibold text-foreground">
                    {t(isGlobal ? 'intl.gl.sectionTitle' : 'gl.sectionTitle')}
                  </h3>
                  <p className="text-xs text-muted-foreground">{t('gl.sectionSubtitle')}</p>
                </div>
                <Badge
                  variant={data.gl.glSubledgerMismatch ? 'warning' : 'success'}
                  className={WRAP_BADGE_CLASS}
                  data-testid="inventory-health-gl-tieout-badge"
                >
                  {data.gl.glSubledgerMismatch
                    ? t(isGlobal ? 'intl.gl.mismatchBadge' : 'gl.mismatchBadge')
                    : t(isGlobal ? 'intl.gl.matchedBadge' : 'gl.matchedBadge')}
                </Badge>
              </div>

              <div
                tabIndex={0}
                role="region"
                aria-labelledby={glHeadingId}
                className="max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Table container={{ className: 'overflow-visible' }}>
                  <caption className="sr-only">
                    {t(isGlobal ? 'intl.gl.caption' : 'gl.caption')}
                  </caption>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('gl.colAccount')}</TableHead>
                      <TableHead scope="col" className="text-right">
                        {t('gl.colBalance')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(
                      [
                        { code: '152', label: t('gl.accounts.152'), value: data.gl.gl152 },
                        { code: '153', label: t('gl.accounts.153'), value: data.gl.gl153 },
                        { code: '155', label: t('gl.accounts.155'), value: data.gl.gl155 },
                        { code: '156', label: t('gl.accounts.156'), value: data.gl.gl156 },
                      ] as const
                    ).map((row) => (
                      <TableRow key={row.code}>
                        <TableCell className="text-xs font-medium text-foreground">
                          {isGlobal ? (
                            row.label
                          ) : (
                            <>
                              <span className="font-mono">TK {row.code}</span> · {row.label}
                            </>
                          )}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          <MoneyText>{formatMoney(row.value, locale, bookCurrency)}</MoneyText>
                        </TableCell>
                      </TableRow>
                    ))}
                    <TableRow className="bg-muted/25 font-medium">
                      <TableCell className="text-xs text-foreground">
                        {t(isGlobal ? 'intl.gl.accounts.gross' : 'gl.accounts.gross')}
                      </TableCell>
                      <TableCell className="text-right text-xs font-semibold">
                        <MoneyText>{formatMoney(data.gl.glInventoryGross, locale, bookCurrency)}</MoneyText>
                      </TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell className="text-xs text-foreground">
                        {isGlobal ? (
                          t('intl.gl.accounts.provision')
                        ) : (
                          <>
                            <span className="font-mono">TK 2294</span> · {t('gl.accounts.2294')}
                          </>
                        )}
                      </TableCell>
                      <TableCell
                        className={cn(
                          'text-right text-xs',
                          data.gl.negative2294Anomaly && 'font-semibold text-destructive',
                        )}
                      >
                        <MoneyText>
                          {formatMoney(data.gl.existingProvision2294, locale, bookCurrency)}
                        </MoneyText>
                      </TableCell>
                    </TableRow>
                    <TableRow className="bg-muted/40 font-semibold">
                      <TableCell className="text-xs text-foreground">
                        {t('gl.accounts.net')}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <MoneyText>{formatMoney(data.gl.glInventoryNet, locale, bookCurrency)}</MoneyText>
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </div>

              <div
                className={cn(
                  'rounded-lg border p-3 text-xs space-y-2',
                  data.gl.glSubledgerMismatch
                    ? 'border-warning/40 bg-warning/10'
                    : 'border-border bg-muted/25',
                )}
                data-testid="inventory-health-gl-156-gap-box"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t(isGlobal ? 'intl.gl.subledgerLabel' : 'gl.subledger156Label')}
                  </span>
                  <span className="font-medium text-foreground">
                    <MoneyText>{formatMoney(data.gl.subledger156Value, locale, bookCurrency)}</MoneyText>
                  </span>
                </div>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t(isGlobal ? 'intl.gl.gapLabel' : 'gl.gap156Label')}
                  </span>
                  <span
                    className={cn(
                      'font-semibold',
                      data.gl.glSubledgerMismatch ? 'text-warning' : 'text-success',
                    )}
                  >
                    <MoneyText>{formatMoney(data.gl.reconciliationGap156, locale, bookCurrency)}</MoneyText>
                  </span>
                </div>
                {data.gl.glSubledgerMismatch && (
                  <>
                    <p className="text-foreground">
                      {t(isGlobal ? 'intl.gl.mismatchHint' : 'gl.mismatchHint')}
                    </p>
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Link
                        to="/$slug/ledger"
                        params={{ slug }}
                        search={
                          isGlobal
                            ? { report: 'generalLedger', period: data.period }
                            : { report: 'generalLedger', account: '156', period: data.period }
                        }
                        className={ACTION_LINK_CLASS}
                        data-testid="inventory-health-open-ledger-156"
                      >
                        <NavIcon name="ledger" className="size-3.5" />
                        <span>{t(isGlobal ? 'intl.gl.actions.openLedger' : 'gl.actions.openLedger')}</span>
                      </Link>
                      {renderStockTabAction(
                        'inventory',
                        t('cogs.actions.closeStockPeriod'),
                        'inventory-health-gap-close-stock',
                      )}
                    </div>
                  </>
                )}
              </div>
            </Card>
          </section>
          )}

          {/* 6. Provision Panel & Draft Provision Trigger (TT 48/2019 Art. 4 in VN; neutral NRV in Global; gated on intl COA or unresolved regime) */}
          {booksRegimePending || booksRegimeError ? null : isIntlChart ? (
            <Card className="p-4 space-y-3" data-testid="inventory-health-intl-provision-unsupported">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('intl.provision.unsupportedTitle', { standard: intlStandardLabel })}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t('intl.provision.unsupportedBody', { standard: intlStandardLabel })}
                  </p>
                </div>
                <Badge
                  variant="outline"
                  className={WRAP_BADGE_CLASS}
                  data-testid="inventory-health-intl-nrv-badge"
                >
                  {t('intl.provision.standardBadge')}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Link
                  to="/$slug/journal"
                  params={{ slug }}
                  className={ACTION_LINK_CLASS}
                  data-testid="inventory-health-intl-open-journal"
                >
                  <NavIcon name="journal" className="size-3.5" />
                  <span>{t('cogs.actions.openJournal')}</span>
                </Link>
              </div>
            </Card>
          ) : (
            <Card className="p-4 space-y-4" data-testid="inventory-health-provision-section">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="text-sm font-semibold text-foreground">
                  {t(isGlobal ? 'intl.provision.sectionTitle' : 'provision.sectionTitle')}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {t(isGlobal ? 'intl.provision.sectionSubtitle' : 'provision.sectionSubtitle')}
                </p>
              </div>
              {isGlobal ? (
                <Badge
                  variant="outline"
                  className={WRAP_BADGE_CLASS}
                  data-testid="inventory-health-intl-nrv-badge"
                >
                  {t('intl.provision.standardBadge')}
                </Badge>
              ) : (
                <LegalCitationBadge
                  legalRefId={data.provisionHint.legalCitationId ?? INVENTORY_PROVISION_LEGAL_CITATION_ID}
                  asOfDate={data.asOf}
                  isOpen={legalDrawerOpen}
                  drawerId={legalSheetId}
                  onOpen={(_resolved, triggerEl) => {
                    setProvisionSheetOpen(false);
                    legalTriggerRef.current = triggerEl;
                    setLegalDrawerOpen(true);
                  }}
                  data-testid="inventory-health-legal-citation-btn"
                />
              )}
            </div>

            <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/25 p-3 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">
                  {t(isGlobal ? 'intl.provision.currentBalanceLabel' : 'provision.current2294Label')}
                </dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground">
                  <MoneyText>
                    {formatMoney(data.provisionHint.existing2294Balance, locale, bookCurrency)}
                  </MoneyText>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('provision.stagnantDeadRefLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground">
                  <MoneyText>
                    {formatMoney(data.provisionHint.stagnantAndDeadValue, locale, bookCurrency)}
                  </MoneyText>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('provision.dead180RefLabel')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground">
                  <MoneyText>
                    {formatMoney(data.provisionHint.dead180PlusValue, locale, bookCurrency)}
                  </MoneyText>
                </dd>
              </div>
            </dl>

            <p className="text-xs text-muted-foreground">
              {t(isGlobal ? 'intl.provision.nrvPolicyNote' : 'provision.nrvPolicyNote')}
            </p>

            {blockingReasons.length > 0 && (
              <Alert
                className="border-warning/40 bg-warning/10 text-foreground"
                data-testid="inventory-health-provision-blocked"
              >
                <AlertTitle>
                  {t(isGlobal ? 'intl.provision.blockedTitle' : 'provision.blockedTitle')}
                </AlertTitle>
                <AlertDescription className="mt-1.5 space-y-2 text-xs text-foreground">
                  <ul className="list-disc space-y-1 pl-4">
                    {blockingReasons.map((reason) => (
                      <li key={reason} data-testid={`inventory-health-block-${reason}`}>
                        {reason === 'unclosed_prior_periods'
                          ? t('provision.blocks.unclosed_prior_periods', {
                              months: data.cogsHealth.unclosedMonths.join(', '),
                            })
                          : reason === 'waiting_shortage_1381'
                            ? t(
                                isGlobal
                                  ? 'intl.provision.blocks.waiting_shortage_1381'
                                  : 'provision.blocks.waiting_shortage_1381',
                                {
                                  amount: formatMoney(
                                    data.provisionHint.prerequisites.waitingShortage1381,
                                    locale,
                                    bookCurrency,
                                  ),
                                },
                              )
                            : reason === 'pending_proposal'
                              ? t(
                                  isGlobal
                                    ? 'intl.provision.blocks.pending_proposal'
                                    : 'provision.blocks.pending_proposal',
                                )
                              : reason === 'negative_2294_anomaly'
                                ? t(
                                    isGlobal
                                      ? 'intl.provision.blocks.negative_2294_anomaly'
                                      : 'provision.blocks.negative_2294_anomaly',
                                  )
                                : t(`provision.blocks.${reason}`)}
                      </li>
                    ))}
                  </ul>
                  {activePendingProposalId && (
                    <div className="pt-1">
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: activePendingProposalId }}
                        className={ACTION_LINK_CLASS}
                        data-testid="inventory-health-pending-proposal-link"
                      >
                        <NavIcon name="inbox" className="size-3.5" />
                        <span>{t('provision.viewPendingProposal')}</span>
                      </Link>
                    </div>
                  )}
                </AlertDescription>
              </Alert>
            )}

            {orgLoaded && !canCreateProvision && (
              <p
                className="text-xs text-muted-foreground"
                data-testid="inventory-health-provision-readonly-notice"
              >
                {t(isGlobal ? 'intl.provision.readOnlyNotice' : 'provision.readOnlyNotice')}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
              <span className="font-mono text-xs text-muted-foreground">
                {data.provisionHint.proposalTag}
              </span>
              <Button
                type="button"
                variant="default"
                size="sm"
                className={WRAP_BUTTON_CLASS}
                disabled={!canOpenProvisionSheet}
                aria-expanded={provisionSheetOpen}
                aria-controls={provisionSheetOpen ? provisionSheetId : undefined}
                onClick={(event) => handleOpenProvisionSheet(event.currentTarget)}
                data-testid="inventory-health-open-provision-btn"
              >
                {t(isGlobal ? 'intl.provision.openSheetButton' : 'provision.openSheetButton')}
              </Button>
            </div>
          </Card>
          )}

          {/* Shared Offline Bitemporal Legal Citation Drawer (VN pack only: TT 48/2019/TT-BTC Art. 4) */}
          {!isGlobal && (
            <LegalArticleDrawer
              open={legalDrawerOpen}
              onClose={() => setLegalDrawerOpen(false)}
              legalRefId={data.provisionHint.legalCitationId ?? INVENTORY_PROVISION_LEGAL_CITATION_ID}
              asOfDate={data.asOf}
              drawerId={legalSheetId}
              finalFocus={() =>
                legalTriggerRef.current?.isConnected ? legalTriggerRef.current : true
              }
              data-testid="inventory-health-legal-drawer"
            />
          )}

          {/* Human-Approved Draft Provision PeekSheet */}
          <PeekSheet
            open={provisionSheetOpen}
            onClose={handleCloseProvisionSheet}
            peekId="inventory-provision-2294"
            title={t(isGlobal ? 'intl.provision.sheetTitle' : 'provision.sheetTitle')}
            description={
              isGlobal
                ? t('intl.provision.sheetIntro', { currency: bookCurrency })
                : t('provision.sheetIntro')
            }
            closeLabel={root('common.close')}
            finalFocus={() =>
              provisionTriggerRef.current?.isConnected ? provisionTriggerRef.current : true
            }
            data-testid="inventory-health-provision-sheet"
            actions={
              !sheetCreatedProposalId ? (
                <div className="flex w-full flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11"
                    disabled={requestMutation.isPending}
                    onClick={handleCloseProvisionSheet}
                  >
                    {root('common.cancel')}
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    className={WRAP_BUTTON_CLASS}
                    loading={requestMutation.isPending}
                    disabled={
                      !scopeMatches ||
                      !booksRegimeResolved ||
                      isIntlChart ||
                      !canCreateProvision ||
                      !ready ||
                      blockingReasons.length > 0 ||
                      !validBalancedDraft ||
                      requestMutation.isPending
                    }
                    onClick={handleSubmitProvision}
                    data-testid="inventory-health-submit-provision-btn"
                  >
                    {t('provision.submitProposalButton')}
                  </Button>
                </div>
              ) : (
                <div className="flex w-full flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={handleCloseProvisionSheet}
                  >
                    {root('common.close')}
                  </Button>
                </div>
              )
            }
          >
            <div id={provisionSheetId} className="space-y-4 text-sm">
              {sheetCreatedProposalId ? (
                <Alert role="status" data-testid="inventory-health-provision-created">
                  <AlertDescription className="space-y-2">
                    <p>
                      {t(
                        isGlobal
                          ? 'intl.provision.proposalCreatedMessage'
                          : 'provision.proposalCreatedMessage',
                      )}
                    </p>
                    <div>
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: sheetCreatedProposalId }}
                        className="inline-flex min-h-11 items-center font-medium text-link underline"
                        data-testid="inventory-health-created-proposal-link"
                      >
                        {t('provision.viewPendingProposal')}
                      </Link>
                    </div>
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <dl className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('provision.voucherDateLabel')}</dt>
                      <dd className="font-mono text-foreground tabular-nums">
                        {formatDate(data.asOf, locale)}
                      </dd>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">
                        {t(
                          isGlobal
                            ? 'intl.provision.currentBalanceLabel'
                            : 'provision.current2294Label',
                        )}
                      </dt>
                      <dd className="font-semibold text-foreground">
                        <MoneyText>
                          {formatMoney(data.provisionHint.existing2294Balance, locale, bookCurrency)}
                        </MoneyText>
                      </dd>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('provision.tagLabel')}</dt>
                      <dd className="font-mono text-foreground">
                        {data.provisionHint.proposalTag}
                      </dd>
                    </div>
                  </dl>

                  <div className="space-y-1.5">
                    <Label htmlFor={targetInputId}>
                      {isGlobal || provisionMinorUnits > 0
                        ? t('intl.provision.targetInputLabel', { currency: bookCurrency })
                        : t('provision.targetInputLabel')}
                    </Label>
                    <Input
                      id={targetInputId}
                      type="text"
                      inputMode={provisionMinorUnits > 0 ? 'decimal' : 'numeric'}
                      className="min-h-11"
                      disabled={requestMutation.isPending}
                      placeholder={
                        provisionMinorUnits > 0
                          ? t('intl.provision.targetInputPlaceholderDecimal')
                          : isGlobal
                            ? t('intl.provision.targetInputPlaceholderWhole')
                            : t('provision.targetInputPlaceholder')
                      }
                      value={targetProvisionInput}
                      onChange={(e) => {
                        setTargetProvisionInput(e.target.value);
                        setTargetInputLocale(locale);
                        setSubmitIdempotencyKey(crypto.randomUUID());
                        setSubmitError(null);
                      }}
                      aria-invalid={
                        draftResult !== null &&
                        !draftResult.ok &&
                        draftResult.reason !== 'empty'
                      }
                      aria-describedby={
                        draftResult !== null && !draftResult.ok && draftResult.reason !== 'empty'
                          ? `${targetInputId}-hint ${targetInputId}-error`
                          : `${targetInputId}-hint`
                      }
                      data-testid="inventory-health-target-provision-input"
                    />
                    <p id={`${targetInputId}-hint`} className="text-xs text-muted-foreground">
                      {t(isGlobal ? 'intl.provision.targetInputHint' : 'provision.targetInputHint')}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={noteInputId}>{t('provision.noteInputLabel')}</Label>
                    <Input
                      id={noteInputId}
                      type="text"
                      maxLength={MAX_PROVISION_NOTE_LEN}
                      className="min-h-11"
                      disabled={requestMutation.isPending}
                      placeholder={t('provision.noteInputPlaceholder')}
                      value={provisionNote}
                      onChange={(e) => {
                        setProvisionNote(e.target.value);
                        setSubmitIdempotencyKey(crypto.randomUUID());
                        setSubmitError(null);
                      }}
                      data-testid="inventory-health-provision-note-input"
                    />
                  </div>

                  {draftResult && !draftResult.ok && draftResult.reason !== 'empty' && (
                    <ErrorText
                      id={`${targetInputId}-error`}
                      data-testid="inventory-health-draft-error"
                    >
                      {draftResult.reason === 'invalid_amount'
                        ? provisionMinorUnits > 0
                          ? t('intl.provision.draftErrors.invalid_amount_decimal', {
                              currency: bookCurrency,
                              decimals: String(provisionMinorUnits),
                            })
                          : isGlobal
                            ? t('intl.provision.draftErrors.invalid_amount_whole', {
                                currency: bookCurrency,
                              })
                            : t('provision.draftErrors.invalid_amount')
                        : draftResult.reason === 'no_change'
                          ? t(
                              isGlobal
                                ? 'intl.provision.draftErrors.no_change'
                                : 'provision.draftErrors.no_change',
                            )
                          : draftResult.reason === 'negative_2294_anomaly'
                            ? t(
                                isGlobal
                                  ? 'intl.provision.draftErrors.negative_2294_anomaly'
                                  : 'provision.draftErrors.negative_2294_anomaly',
                              )
                            : t(`provision.draftErrors.${draftResult.reason}`)}
                    </ErrorText>
                  )}

                  {validBalancedDraft && (
                    <div className="space-y-3" data-testid="inventory-health-draft-preview">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3
                          id={previewHeadingId}
                          className="text-xs font-semibold text-muted-foreground"
                        >
                          {t('provision.previewTitle')}
                        </h3>
                        <Badge
                          variant={
                            validBalancedDraft.direction === 'top_up' ? 'warning' : 'success'
                          }
                          className={WRAP_BADGE_CLASS}
                          data-testid="inventory-health-draft-direction-badge"
                        >
                          {t(
                            isGlobal
                              ? `intl.provision.direction.${validBalancedDraft.direction}`
                              : `provision.direction.${validBalancedDraft.direction}`,
                          )}
                        </Badge>
                      </div>

                      <p
                        className="rounded-md border border-border bg-background p-2.5 text-xs text-foreground break-words"
                        data-testid="inventory-health-draft-description"
                      >
                        {validBalancedDraft.description}
                      </p>

                      <div
                        tabIndex={0}
                        role="region"
                        aria-labelledby={previewHeadingId}
                        className="max-w-full overflow-x-auto rounded-lg border border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Table
                          container={{ className: 'overflow-visible' }}
                          className="text-xs"
                          data-testid="inventory-health-draft-lines"
                        >
                          <caption className="sr-only">
                            {t(isGlobal ? 'intl.provision.previewCaption' : 'provision.previewCaption')}
                          </caption>
                          <TableHeader className="bg-muted/40">
                            <TableRow>
                              <TableHead scope="col">{t('provision.columns.account')}</TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('provision.columns.debit')}
                              </TableHead>
                              <TableHead scope="col" className="text-right">
                                {t('provision.columns.credit')}
                              </TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {validBalancedDraft.lines.map((line, index) => (
                              <TableRow key={`${line.account}-${index}`}>
                                <TableCell className="font-mono text-foreground">
                                  {line.account}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-foreground">
                                  {formatMoney(line.debit, locale, bookCurrency)}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-foreground">
                                  {formatMoney(line.credit, locale, bookCurrency)}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                          <TableFooter>
                            <TableRow>
                              <TableHead scope="row" className="font-semibold text-foreground">
                                {t('provision.columns.total')}
                              </TableHead>
                              <TableCell className="text-right font-semibold tabular-nums text-foreground">
                                {formatMoney(validBalancedDraft.totalDebit, locale, bookCurrency)}
                              </TableCell>
                              <TableCell className="text-right font-semibold tabular-nums text-foreground">
                                {formatMoney(validBalancedDraft.totalCredit, locale, bookCurrency)}
                              </TableCell>
                            </TableRow>
                          </TableFooter>
                        </Table>
                      </div>

                      {validBalancedDraft.roundedToWholeVnd && (
                        <p className="text-xs text-muted-foreground">
                          {isGlobal || provisionMinorUnits > 0
                            ? t('intl.provision.roundedToBookCurrencyNote', {
                                currency: bookCurrency,
                              })
                            : t('provision.roundedToWholeVndNote')}
                        </p>
                      )}
                    </div>
                  )}

                  <Alert>
                    <AlertDescription className="text-xs">
                      {t('provision.humanApprovalNotice')}
                    </AlertDescription>
                  </Alert>

                  {submitError && <ErrorText>{submitError}</ErrorText>}
                </>
              )}
            </div>
          </PeekSheet>
        </div>
      )}
    </section>
  );
}
