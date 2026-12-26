// SPDX-License-Identifier: AGPL-3.0-only
// Pure data model, decimal-safe BigInt stage totals, filters, validation, and URL builders for Mobile CRM Deals Pipeline (issue #13112, Wave J5).

import type { LudyClient } from '@ludy/client';
import { formatMoney, type Locale } from '../approvals/format.ts';
import { isAuthBlockingError, isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';

export type DealRecord = Awaited<ReturnType<LudyClient['crm']['deals']['get']>>;
export type DealPage = Awaited<ReturnType<LudyClient['crm']['deals']['list']>>;
export type PipelineStageRecord = Awaited<ReturnType<LudyClient['crm']['pipeline']['stages']>>[number];
export type DealPartyChoice = Awaited<ReturnType<LudyClient['crm']['parties']['search']>>[number];
export type DealQuoteSummary = Awaited<ReturnType<LudyClient['crm']['quotes']['byDeal']>>[number];
export type DealOrderSummary = Awaited<ReturnType<LudyClient['crm']['salesOrders']['byDeal']>>[number];

export type DealStatusFilter = 'all' | 'open' | 'won' | 'lost';

export const DEAL_TITLE_MAX = 200;
export const DEAL_LOST_REASON_MAX = 200;
export const DEAL_NOTE_TITLE_MAX = 300;
export const DEAL_NOTE_BODY_MAX = 10000;
export const DEAL_PAGE_LIMIT = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEAL_AMOUNT_RE = /^\d{1,18}(?:\.\d{1,2})?$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DECIMAL_PARSE_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

export interface CurrencyTotal {
  currency: string;
  total: string;
}

export interface StageDealGroup {
  stage: PipelineStageRecord;
  deals: DealRecord[];
  count: number;
  totals: CurrencyTotal[];
}

export type DealsErrorReason =
  | 'auth'
  | 'offline'
  | 'module-disabled'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'generic';

/** Normalizes Vietnamese text (strips diacritics and folds đ/Đ) for client-side search. */
export function foldVietnameseText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

/** Filters deals by status filter, optional stageId, and accent-insensitive query matching title or customer name. */
export function filterDeals(
  deals: readonly DealRecord[],
  options: {
    statusFilter: DealStatusFilter;
    stageId?: string | null;
    searchQuery?: string;
  },
): DealRecord[] {
  const needle = foldVietnameseText(options.searchQuery ?? '');
  return deals.filter((deal) => {
    if (options.statusFilter !== 'all' && deal.stageKind !== options.statusFilter) {
      return false;
    }
    if (options.stageId && deal.stageId !== options.stageId) {
      return false;
    }
    if (needle.length > 0) {
      const titleMatch = foldVietnameseText(deal.title).includes(needle);
      const partyMatch = foldVietnameseText(deal.partyName).includes(needle);
      if (!titleMatch && !partyMatch) return false;
    }
    return true;
  });
}

/** Exact BigInt addition of decimal strings (never JS floats). Returns null if any value is non-decimal. */
export function sumDecimalAmountsExact(values: readonly string[]): string | null {
  if (values.length === 0) return '0';
  const parsed: Array<{ neg: boolean; intPart: string; fracPart: string }> = [];
  let maxScale = 0;

  for (const raw of values) {
    const trimmed = raw.trim();
    const match = DECIMAL_PARSE_RE.exec(trimmed);
    if (!match) return null;
    const neg = match[1] === '-';
    const intPart = match[2] ?? '0';
    const fracPart = match[3] ?? '';
    if (fracPart.length > maxScale) maxScale = fracPart.length;
    parsed.push({ neg, intPart, fracPart });
  }

  let total = 0n;
  for (const item of parsed) {
    const scaled = BigInt(`${item.intPart}${item.fracPart.padEnd(maxScale, '0')}`);
    total += item.neg ? -scaled : scaled;
  }

  if (total === 0n) return '0';
  const neg = total < 0n;
  const digits = (neg ? -total : total).toString().padStart(maxScale + 1, '0');
  if (maxScale === 0) return `${neg ? '-' : ''}${digits}`;
  const intOut = digits.slice(0, digits.length - maxScale);
  const fracOut = digits.slice(digits.length - maxScale).replace(/0+$/, '');
  return fracOut.length > 0 ? `${neg ? '-' : ''}${intOut}.${fracOut}` : `${neg ? '-' : ''}${intOut}`;
}

/** Groups deal amounts strictly by ISO currency (never adds across currencies). */
export function sumDealsByCurrency(deals: readonly Pick<DealRecord, 'amount' | 'currency'>[]): CurrencyTotal[] {
  const byCurrency = new Map<string, string[]>();
  for (const deal of deals) {
    const code = (deal.currency || 'VND').trim().toUpperCase();
    const list = byCurrency.get(code);
    if (list) list.push(deal.amount);
    else byCurrency.set(code, [deal.amount]);
  }
  const out: CurrencyTotal[] = [];
  for (const [currency, amounts] of byCurrency) {
    const total = sumDecimalAmountsExact(amounts);
    if (total !== null) {
      out.push({ currency, total });
    }
  }
  return out;
}

/** Formats currency-grouped totals for a stage header (e.g. "25.000.000 ₫ | 1.200 USD"). */
export function formatCurrencyTotals(totals: readonly CurrencyTotal[], locale: Locale): string {
  return totals.map((entry) => formatMoney(entry.total, entry.currency, locale)).join(' | ');
}

/**
 * Returns open stages eligible for creating a new deal, excluding archived pipelines when activePipelineIds is known.
 */
export function filterActiveOpenStages(
  stages: readonly PipelineStageRecord[],
  activePipelineIds: readonly string[] | null,
): PipelineStageRecord[] {
  const open = stages.filter((s) => s.kind === 'open');
  if (activePipelineIds !== null) {
    const activeOrder = new Map<string, number>();
    for (let i = 0; i < activePipelineIds.length; i += 1) {
      activeOrder.set(activePipelineIds[i]!, i);
    }
    return open
      .filter((s) => (s.pipelineId ? activeOrder.has(s.pipelineId) : activeOrder.size > 0))
      .sort((a, b) => {
        const pa = activeOrder.get(a.pipelineId ?? '') ?? Number.MAX_SAFE_INTEGER;
        const pb = activeOrder.get(b.pipelineId ?? '') ?? Number.MAX_SAFE_INTEGER;
        if (pa !== pb) return pa - pb;
        return a.position - b.position;
      });
  }
  const pipelineOrder = new Map<string, number>();
  for (const stage of open) {
    const key = stage.pipelineId ?? '';
    if (!pipelineOrder.has(key)) {
      pipelineOrder.set(key, pipelineOrder.size);
    }
  }
  return [...open].sort((a, b) => {
    const pa = pipelineOrder.get(a.pipelineId ?? '') ?? 0;
    const pb = pipelineOrder.get(b.pipelineId ?? '') ?? 0;
    if (pa !== pb) return pa - pb;
    return a.position - b.position;
  });
}

/** Groups deals into ordered pipeline stages with exact per-stage counts and decimal totals. */
export function groupDealsByStage(
  stages: readonly PipelineStageRecord[],
  deals: readonly DealRecord[],
  options: { statusFilter?: DealStatusFilter } = {},
): StageDealGroup[] {
  const statusFilter = options.statusFilter ?? 'all';
  const pipelineOrder = new Map<string, number>();
  for (const stage of stages) {
    const key = stage.pipelineId ?? '';
    if (!pipelineOrder.has(key)) {
      pipelineOrder.set(key, pipelineOrder.size);
    }
  }
  const sortedStages = [...stages]
    .filter((stage) => statusFilter === 'all' || stage.kind === statusFilter)
    .sort((a, b) => {
      const pa = pipelineOrder.get(a.pipelineId ?? '') ?? 0;
      const pb = pipelineOrder.get(b.pipelineId ?? '') ?? 0;
      if (pa !== pb) return pa - pb;
      return a.position - b.position;
    });

  const byStage = new Map<string, DealRecord[]>();
  for (const deal of deals) {
    const list = byStage.get(deal.stageId);
    if (list) list.push(deal);
    else byStage.set(deal.stageId, [deal]);
  }

  return sortedStages.map((stage) => {
    const stageDeals = byStage.get(stage.id) ?? [];
    return {
      stage,
      deals: stageDeals,
      count: stageDeals.length,
      totals: sumDealsByCurrency(stageDeals),
    };
  });
}

/** Deduplicates paginated deal pages while preserving server order. */
export function mergeDealPages(pages: readonly DealPage[]): DealRecord[] {
  const seen = new Set<string>();
  const out: DealRecord[] = [];
  for (const page of pages) {
    for (const deal of page.items) {
      if (seen.has(deal.id)) continue;
      seen.add(deal.id);
      out.push(deal);
    }
  }
  return out;
}

/** Checks that a YYYY-MM-DD string represents an actual calendar date. */
export function isValidIsoDate(raw: string): boolean {
  const match = ISO_DATE_RE.exec(raw);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export type DealCreateValidationResult =
  | {
      ok: true;
      partyId: string;
      title: string;
      amount: string;
      expectedClose: string | null;
      stageId?: string;
    }
  | {
      ok: false;
      reason: 'missing-party' | 'missing-title' | 'title-too-long' | 'invalid-amount' | 'invalid-date' | 'invalid-char';
    };

export function validateDealCreateInput(input: {
  partyId: string | null | undefined;
  title: string;
  amount: string;
  expectedClose: string;
  stageId?: string | null;
}): DealCreateValidationResult {
  const partyId = (input.partyId ?? '').trim();
  if (!partyId || !UUID_RE.test(partyId)) {
    return { ok: false, reason: 'missing-party' };
  }
  if (input.title.includes('\u0000') || input.amount.includes('\u0000') || input.expectedClose.includes('\u0000')) {
    return { ok: false, reason: 'invalid-char' };
  }
  const title = input.title.trim();
  if (title.length === 0) return { ok: false, reason: 'missing-title' };
  if (title.length > DEAL_TITLE_MAX) return { ok: false, reason: 'title-too-long' };

  const normalizedAmount = input.amount.trim();
  if (!DEAL_AMOUNT_RE.test(normalizedAmount)) {
    return { ok: false, reason: 'invalid-amount' };
  }

  const rawDate = input.expectedClose.trim();
  let expectedClose: string | null = null;
  if (rawDate.length > 0) {
    if (!isValidIsoDate(rawDate)) return { ok: false, reason: 'invalid-date' };
    expectedClose = rawDate;
  }

  const stageId = input.stageId?.trim();
  return {
    ok: true,
    partyId,
    title,
    amount: normalizedAmount,
    expectedClose,
    ...(stageId && UUID_RE.test(stageId) ? { stageId } : {}),
  };
}

export type DealMoveValidationResult =
  | { ok: true; stageId: string; lostReason: string | null }
  | { ok: false; reason: 'same-stage' | 'invalid-stage' | 'lost-reason-too-long' | 'invalid-char' };

export function validateDealMoveInput(input: {
  currentStageId: string;
  targetStage: PipelineStageRecord | null | undefined;
  lostReason: string;
}): DealMoveValidationResult {
  if (!input.targetStage || !UUID_RE.test(input.targetStage.id)) {
    return { ok: false, reason: 'invalid-stage' };
  }
  if (input.targetStage.id === input.currentStageId) {
    return { ok: false, reason: 'same-stage' };
  }
  if (input.lostReason.includes('\u0000')) {
    return { ok: false, reason: 'invalid-char' };
  }
  const trimmedReason = input.lostReason.trim();
  if (trimmedReason.length > DEAL_LOST_REASON_MAX) {
    return { ok: false, reason: 'lost-reason-too-long' };
  }
  return {
    ok: true,
    stageId: input.targetStage.id,
    lostReason: input.targetStage.kind === 'lost' && trimmedReason.length > 0 ? trimmedReason : null,
  };
}

export type DealQuickNoteValidationResult =
  | { ok: true; title: string; summary: string }
  | { ok: false; reason: 'empty' | 'invalid-char' | 'too-long' };

export function validateDealQuickNoteInput(input: {
  dealTitle: string;
  title: string;
  body: string;
  locale: Locale;
}): DealQuickNoteValidationResult {
  if (input.title.includes('\u0000') || input.body.includes('\u0000')) {
    return { ok: false, reason: 'invalid-char' };
  }
  const summary = input.body.trim();
  if (summary.length === 0) return { ok: false, reason: 'empty' };
  if (summary.length > DEAL_NOTE_BODY_MAX) return { ok: false, reason: 'too-long' };

  const customTitle = input.title.trim();
  const fallbackPrefix = input.locale === 'en' ? 'Deal note' : 'Ghi chú cơ hội';
  const rawTitle = customTitle.length > 0 ? customTitle : `${fallbackPrefix}: ${input.dealTitle.trim()}`;
  const title = rawTitle.slice(0, DEAL_NOTE_TITLE_MAX);
  return { ok: true, title, summary };
}

export function buildDealsListWebPath(): string {
  return '/deals';
}

export function buildDealDetailWebPath(dealId: string): string | null {
  const trimmed = dealId.trim();
  if (!UUID_RE.test(trimmed)) return null;
  return `/deals?deal=${encodeURIComponent(trimmed)}`;
}

export function classifyDealsError(error: unknown): {
  reason: DealsErrorReason;
  code: string | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (isAuthBlockingError(error)) return { reason: 'auth', code, message };
  if (code === 'MODULE_OFF') return { reason: 'module-disabled', code, message };
  if (status === 404 || code === 'NOT_FOUND' || code === 'DEAL_NOT_FOUND') {
    return { reason: 'not-found', code, message };
  }
  if (status === 409 || code === 'CONFLICT' || code === 'VERSION_CONFLICT') {
    return { reason: 'conflict', code, message };
  }
  if (status === 403 || code === 'FORBIDDEN') {
    return { reason: 'forbidden', code, message };
  }
  if (isLikelyNetworkError(error)) return { reason: 'offline', code, message };
  return { reason: 'generic', code, message };
}

export function resolveDealStageName(
  stageId: string,
  stageKind: DealRecord['stageKind'],
  stages: readonly PipelineStageRecord[],
  locale: Locale,
): string {
  const found = stages.find((s) => s.id === stageId);
  if (found) return found.name;
  if (stageKind === 'won') return locale === 'en' ? 'Won' : 'Thắng';
  if (stageKind === 'lost') return locale === 'en' ? 'Lost' : 'Thua';
  return locale === 'en' ? 'Open' : 'Đang mở';
}
