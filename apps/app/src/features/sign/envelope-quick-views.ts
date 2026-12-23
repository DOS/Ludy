// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic operational quick-view filter and count helpers for the eSign Envelopes list
// (Wave 40A, Slice 117, #12132). Operates strictly on the already-authorized envelope list with
// zero extra backend queries and 100% AI-off parity.
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import { isEnvelopeExpiringSoon } from '../../lib/sign-dashboard-layout.ts';

/** Threshold (48 hours) after which an active awaiting envelope is flagged as stalled. */
export const STALLED_ENVELOPE_THRESHOLD_HOURS = 48;
const STALLED_ENVELOPE_THRESHOLD_MS = STALLED_ENVELOPE_THRESHOLD_HOURS * 3_600_000;

export const ENVELOPE_QUICK_VIEWS = [
  'all',
  'awaiting',
  'stalled',
  'change_requested',
  'deposit_pending',
  'expiring',
] as const;

export type EnvelopeQuickView = (typeof ENVELOPE_QUICK_VIEWS)[number];

const VALID_QUICK_VIEWS: ReadonlySet<string> = new Set<string>(ENVELOPE_QUICK_VIEWS);

export interface EnvelopeQuickViewCounts {
  all: number;
  awaiting: number;
  stalled: number;
  change_requested: number;
  deposit_pending: number;
  expiring: number;
}

export interface EnvelopeQuickViewOptions {
  /** Reference epoch in ms; pass null during SSR to avoid hydration mismatch on time-windowed checks. */
  nowMs?: number | null | undefined;
  /** Envelope IDs with pending/unreconciled deposits (derived from already-loaded radar deposits). */
  depositPendingEnvelopeIds?: ReadonlySet<string> | undefined;
  /** Optional additional envelope IDs flagged with signer/reviewer change requests. */
  changeRequestedEnvelopeIds?: ReadonlySet<string> | undefined;
}

/**
 * Validates a `?view=` query parameter against the allowed quick views,
 * falling back safely to `'all'` on missing, empty, or unknown values.
 */
export function parseEnvelopeQuickViewParam(raw: string | null | undefined): EnvelopeQuickView {
  if (typeof raw !== 'string') return 'all';
  const trimmed = raw.trim();
  if (VALID_QUICK_VIEWS.has(trimmed)) {
    return trimmed as EnvelopeQuickView;
  }
  return 'all';
}

function isAwaitingCustomerSignature(item: Pick<SignEnvelopeSummary, 'status'>): boolean {
  return item.status === 'sent' || item.status === 'in_progress';
}

function isStalledOver48h(
  item: Pick<SignEnvelopeSummary, 'status' | 'sentAt' | 'recipients'>,
  nowMs: number | null,
): boolean {
  if (nowMs === null || !Number.isFinite(nowMs)) return false;
  if (!isAwaitingCustomerSignature(item)) return false;

  const recipients = item.recipients ?? [];
  for (const recipient of recipients) {
    if (
      recipient.status !== 'signed' &&
      recipient.status !== 'declined' &&
      recipient.status !== 'voided' &&
      recipient.status !== 'expired' &&
      recipient.viewedAt
    ) {
      const viewedMs = Date.parse(recipient.viewedAt);
      if (Number.isFinite(viewedMs) && nowMs - viewedMs > STALLED_ENVELOPE_THRESHOLD_MS) {
        return true;
      }
    }
  }

  if (item.sentAt) {
    const sentMs = Date.parse(item.sentAt);
    if (Number.isFinite(sentMs) && nowMs - sentMs > STALLED_ENVELOPE_THRESHOLD_MS) {
      return true;
    }
  }

  return false;
}

function hasChangeRequested(
  item: Pick<SignEnvelopeSummary, 'id' | 'status' | 'approvalStatus'>,
  changeRequestedEnvelopeIds?: ReadonlySet<string>,
): boolean {
  const isDraftChangesRequested = item.status === 'draft' && item.approvalStatus === 'changes_requested';
  return isDraftChangesRequested || Boolean(changeRequestedEnvelopeIds?.has(item.id));
}

function hasDepositPending(
  item: Pick<SignEnvelopeSummary, 'id'>,
  depositPendingEnvelopeIds?: ReadonlySet<string>,
): boolean {
  return Boolean(depositPendingEnvelopeIds?.has(item.id));
}

function resolveNowMs(options?: EnvelopeQuickViewOptions): number | null {
  if (options && 'nowMs' in options) {
    return options.nowMs ?? null;
  }
  return Date.now();
}

export function matchesEnvelopeQuickView(
  item: SignEnvelopeSummary,
  view: EnvelopeQuickView,
  options?: EnvelopeQuickViewOptions,
): boolean {
  switch (view) {
    case 'all':
      return true;
    case 'awaiting':
      return isAwaitingCustomerSignature(item);
    case 'stalled':
      return isStalledOver48h(item, resolveNowMs(options));
    case 'change_requested':
      return hasChangeRequested(item, options?.changeRequestedEnvelopeIds);
    case 'deposit_pending':
      return hasDepositPending(item, options?.depositPendingEnvelopeIds);
    case 'expiring':
      return isEnvelopeExpiringSoon(item, resolveNowMs(options));
  }
}

/**
 * Computes live counts for all operational quick views in a single O(n) pass over the
 * already-authorized envelope list (strictly preserving hr_contract and meeting_minutes visibility).
 */
export function computeEnvelopeQuickViewCounts(
  envelopes: readonly SignEnvelopeSummary[],
  options?: EnvelopeQuickViewOptions,
): EnvelopeQuickViewCounts {
  const nowMs = resolveNowMs(options);
  const depositPendingIds = options?.depositPendingEnvelopeIds;
  const changeRequestedIds = options?.changeRequestedEnvelopeIds;

  let awaiting = 0;
  let stalled = 0;
  let changeRequested = 0;
  let depositPending = 0;
  let expiring = 0;

  for (const item of envelopes) {
    if (isAwaitingCustomerSignature(item)) {
      awaiting += 1;
      if (isStalledOver48h(item, nowMs)) {
        stalled += 1;
      }
      if (isEnvelopeExpiringSoon(item, nowMs)) {
        expiring += 1;
      }
    }
    if (hasChangeRequested(item, changeRequestedIds)) {
      changeRequested += 1;
    }
    if (hasDepositPending(item, depositPendingIds)) {
      depositPending += 1;
    }
  }

  return {
    all: envelopes.length,
    awaiting,
    stalled,
    change_requested: changeRequested,
    deposit_pending: depositPending,
    expiring,
  };
}

/**
 * Filters the already-authorized envelope list by the active operational quick view.
 * Always returns a new array preserving input ordering and source-kind visibility.
 */
export function filterEnvelopesByQuickView(
  envelopes: readonly SignEnvelopeSummary[],
  view: EnvelopeQuickView,
  options?: EnvelopeQuickViewOptions,
): SignEnvelopeSummary[] {
  if (view === 'all') {
    return [...envelopes];
  }
  const nowMs = resolveNowMs(options);
  const resolved: EnvelopeQuickViewOptions = {
    nowMs,
    depositPendingEnvelopeIds: options?.depositPendingEnvelopeIds,
    changeRequestedEnvelopeIds: options?.changeRequestedEnvelopeIds,
  };
  return envelopes.filter((item) => matchesEnvelopeQuickView(item, view, resolved));
}
