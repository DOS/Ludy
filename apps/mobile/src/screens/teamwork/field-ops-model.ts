// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, BigInt decimal-string money & quantity arithmetic (zero JS float math),
// contract-aligned input validators, single-flight action lock, StepUpGate / MFA recovery wrappers,
// and strongly-typed LudyClient RPC helpers for Mobile Project Field Ops (issue #11749).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { StepUpGate } from '../../auth/step-up.ts';
import type { MessageKey } from '../../i18n.ts';
import { createIdempotencyKey, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  type CachedCashAdvanceProposalStatus,
  type CachedCashAdvanceStatus,
  type CachedFieldOpsCashAdvance,
  type CachedFieldOpsCurrency,
  type CachedFieldOpsMaterial,
  type CachedFieldOpsWorkOrder,
  type CachedMaterialSourceKind,
  type CachedMaterialStatus,
  type CachedProjectFieldOpsSnapshot,
  type CachedWorkOrderPayableStatus,
  type CachedWorkOrderStatus,
  type CachedWorkOrderVatRate,
} from './field-ops-cache.ts';
import type { TeamworkErrorKind } from './model.ts';

export const FIELD_OPS_TABS = ['work-orders', 'cash-advances', 'materials'] as const;
export type FieldOpsTab = (typeof FIELD_OPS_TABS)[number];

export const WORK_ORDER_VAT_RATES: readonly CachedWorkOrderVatRate[] = [
  'KCT',
  '0%',
  '5%',
  '8%',
  '10%',
];
export const MATERIAL_RETURN_KINDS = ['partial_return', 'full_return', 'void'] as const;
export type MaterialReturnKind = (typeof MATERIAL_RETURN_KINDS)[number];

export type FieldOpsExpenseCategory = Parameters<
  LudyClient['projects']['cashAdvances']['settleExpense']
>[0]['category'];
export const FIELD_OPS_EXPENSE_CATEGORIES: readonly FieldOpsExpenseCategory[] = [
  'contractor',
  'equipment',
  'travel',
  'software',
  'ads',
  'other',
];

export type FieldOpsPaymentMethod = NonNullable<
  Parameters<LudyClient['projects']['cashAdvances']['proposeFinanceSettlement']>[0]['paymentMethod']
>;

export const FIELD_OPS_LIST_LIMIT = 50;
export const FIELD_OPS_MAX_LIVE_PAGES = 4;
export const FIELD_OPS_LIVE_FINANCE_MAX = 50;
export const MAX_WORK_ORDER_DECISION_NOTE_LEN = 2000;
export const MAX_RECIPIENT_NAME_LEN = 120;
export const MAX_ADVANCE_PURPOSE_LEN = 500;
export const MAX_EXPENSE_TITLE_LEN = 200;
export const MAX_EXPENSE_NOTE_LEN = 1000;
export const MAX_VENDOR_NAME_LEN = 120;
export const MAX_MATERIAL_CODE_LEN = 64;
export const MAX_MATERIAL_NAME_LEN = 200;
export const MAX_MATERIAL_UNIT_LEN = 40;
export const MAX_FIELD_OPS_NOTE_LEN = 2000;

export type WorkOrderListApiResult = Awaited<ReturnType<LudyClient['projects']['workOrders']['list']>>;
export type WorkOrderGetApiResult = Awaited<ReturnType<LudyClient['projects']['workOrders']['get']>>;
export type WorkOrderAcceptApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['accept']>
>;
export type WorkOrderRequestRevisionApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['requestRevision']>
>;
export type WorkOrderAuditSubmissionApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['auditSubmission']>
>;

export type CashAdvanceListApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['list']>
>;
export type CashAdvanceCreateApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['create']>
>;
export type CashAdvanceSettleExpenseApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['settleExpense']>
>;
export type CashAdvanceRecordCashReturnApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['recordCashReturn']>
>;
export type CashAdvanceProposeFinanceAdvanceApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['proposeFinanceAdvance']>
>;
export type CashAdvanceProposeFinanceSettlementApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['proposeFinanceSettlement']>
>;

export type MaterialListApiResult = Awaited<ReturnType<LudyClient['projects']['materials']['list']>>;
export type MaterialFinanceCatalogApiResult = Awaited<
  ReturnType<LudyClient['projects']['materials']['financeCatalog']>
>;
export type MaterialIssueApiResult = Awaited<ReturnType<LudyClient['projects']['materials']['issue']>>;
export type MaterialReturnApiResult = Awaited<
  ReturnType<LudyClient['projects']['materials']['returnMaterial']>
>;

export interface FieldOpsClient {
  projects: {
    workOrders: Pick<
      LudyClient['projects']['workOrders'],
      'list' | 'get' | 'accept' | 'requestRevision' | 'auditSubmission'
    >;
    cashAdvances: Pick<
      LudyClient['projects']['cashAdvances'],
      | 'list'
      | 'liveFinanceStatus'
      | 'create'
      | 'settleExpense'
      | 'recordCashReturn'
      | 'proposeFinanceAdvance'
      | 'proposeFinanceSettlement'
    >;
    materials: Pick<
      LudyClient['projects']['materials'],
      'list' | 'financeCatalog' | 'issue' | 'returnMaterial'
    >;
    budgetLines?: Pick<LudyClient['projects']['budgetLines'], 'list'> | undefined;
  };
}

export type FieldOpsErrorKind =
  | TeamworkErrorKind
  | 'step-up-cancelled'
  | 'step-up-account-mismatch'
  | 'step-up-failed'
  | 'validation';

export type FieldOpsActionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: FieldOpsErrorKind; code: string | null; message: string | null };

export interface FieldOpsSectionErrors {
  workOrders: boolean;
  cashAdvances: boolean;
  materials: boolean;
}

export type FieldOpsLoadOutcome =
  | {
      ok: true;
      value: CachedProjectFieldOpsSnapshot;
      partial: boolean;
      partialFailureCount: number;
      sectionErrors: FieldOpsSectionErrors;
    }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export interface FieldOpsIdempotencyRegistry {
  /**
   * Returns an existing idempotency key for `(slotKey, payloadFingerprint)` so retries after a lost
   * response reuse the same key; mints a fresh UUID v4 whenever the payload fingerprint changes.
   */
  getOrCreate(slotKey: string, payloadFingerprint: string): string;
  /** Drops the stored key once the mutation succeeds or is definitively rejected. */
  clear(slotKey: string): void;
  /** Drops all pending keys (called on sign-out or org switch). */
  clearAll(): void;
}

export function createFieldOpsIdempotencyRegistry(
  crypto: RandomBytesPort,
): FieldOpsIdempotencyRegistry {
  const entries = new Map<string, { fingerprint: string; key: string }>();
  return {
    getOrCreate(slotKey: string, payloadFingerprint: string): string {
      const existing = entries.get(slotKey);
      if (existing && existing.fingerprint === payloadFingerprint) {
        return existing.key;
      }
      const key = createIdempotencyKey(crypto);
      entries.set(slotKey, { fingerprint: payloadFingerprint, key });
      return key;
    },
    clear(slotKey: string): void {
      entries.delete(slotKey);
    },
    clearAll(): void {
      entries.clear();
    },
  };
}

/**
 * Process-lifetime scoped idempotency store that survives sheet unmount/remount while the same
 * session/org is active, and is wiped immediately on org switch or sign-out.
 */
export interface ScopedFieldOpsIdempotencyStore {
  getOrCreate(
    scopeKey: string,
    slotKey: string,
    payloadFingerprint: string,
    crypto: RandomBytesPort,
  ): string;
  clear(scopeKey: string, slotKey: string): void;
  clearScope(scopeKey: string): void;
  clearAll(): void;
}

export function createScopedFieldOpsIdempotencyStore(): ScopedFieldOpsIdempotencyStore {
  const entries = new Map<string, { fingerprint: string; key: string }>();
  const makeKey = (scopeKey: string, slotKey: string) => `${scopeKey}::${slotKey}`;
  return {
    getOrCreate(scopeKey, slotKey, payloadFingerprint, crypto) {
      const composite = makeKey(scopeKey, slotKey);
      const existing = entries.get(composite);
      if (existing && existing.fingerprint === payloadFingerprint) {
        return existing.key;
      }
      const key = createIdempotencyKey(crypto);
      entries.set(composite, { fingerprint: payloadFingerprint, key });
      return key;
    },
    clear(scopeKey, slotKey) {
      entries.delete(makeKey(scopeKey, slotKey));
    },
    clearScope(scopeKey) {
      const prefix = `${scopeKey}::`;
      for (const k of Array.from(entries.keys())) {
        if (k.startsWith(prefix)) entries.delete(k);
      }
    },
    clearAll() {
      entries.clear();
    },
  };
}

export const sharedFieldOpsIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainIdempotencyKeyAfterError(
  kind: FieldOpsErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  return (
    kind === 'offline' ||
    kind === 'generic' ||
    kind === 'mfa' ||
    kind === 'step-up-cancelled' ||
    kind === 'step-up-account-mismatch' ||
    kind === 'step-up-failed'
  );
}

/**
 * Default Finance warehouse sync flag by return kind:
 * returns default to true when direct stock write is permitted; void defaults to false so users
 * must explicitly opt in before reversing a posted Finance stock move (which cannot be relinked).
 */
export function defaultMaterialSyncStockForReturnKind(
  returnKind: MaterialReturnKind,
  sourceKind: CachedMaterialSourceKind,
  canDirectStockWrite: boolean,
): boolean {
  if (sourceKind !== 'finance_stock' || !canDirectStockWrite) return false;
  return returnKind !== 'void';
}

export interface WorkOrderAmountMismatchCheck {
  hasMismatch: boolean;
  agreedAmount: string;
  claimedAmount: string | null;
  acceptedAmount: string;
}

export type WorkOrderClaimedAmountSource = Pick<
  CachedFieldOpsWorkOrder,
  'latestClaimedAmount'
> & {
  latestRoundNo?: number;
};

export interface WorkOrderDetailClaimedAmountSource {
  latestClaimedAmount?: string | null;
  latestRoundNo?: number;
  submissions?: ReadonlyArray<{
    roundNo: number;
    claimedAmount: string;
  }>;
}

export interface WorkOrderAcceptFormValues {
  amount: string;
  vatRate: CachedWorkOrderVatRate;
  createPayable: boolean;
  createVendorIfMissing: boolean;
}

export interface WorkOrderAcceptFormDirty {
  amount: boolean;
  vatRate: boolean;
  createPayable: boolean;
  createVendorIfMissing: boolean;
}

export interface WorkOrderDetailSeqFence {
  /** Issues a globally monotonic sequence token scoped to one work order. */
  next(workOrderId: string): number;
  /** Invalidates any in-flight detail fetch for only this work order. */
  invalidate(workOrderId: string): void;
  /** Invalidates all in-flight detail fetches across every work order (e.g. scope/project switch). */
  invalidateAll(): void;
  /** Returns true iff `seq` is still the latest issued sequence for `workOrderId`. */
  isCurrent(workOrderId: string, seq: number): boolean;
}

export function createWorkOrderDetailSeqFence(): WorkOrderDetailSeqFence {
  let counter = 0;
  const seqById = new Map<string, number>();
  return {
    next(workOrderId: string): number {
      counter += 1;
      seqById.set(workOrderId, counter);
      return counter;
    },
    invalidate(workOrderId: string): void {
      counter += 1;
      seqById.set(workOrderId, counter);
    },
    invalidateAll(): void {
      counter += 1;
      seqById.clear();
    },
    isCurrent(workOrderId: string, seq: number): boolean {
      return seqById.get(workOrderId) === seq;
    },
  };
}

/**
 * Acceptance is allowed only when online and a fresh work-order detail load has succeeded
 * (never while detail is loading, failed, or unloaded).
 */
export function canAcceptWorkOrderWithDetailState(state: {
  isReadOnly: boolean;
  isLoadingDetail: boolean;
  hasDetailLoadError: boolean;
  hasLoadedDetail: boolean;
}): boolean {
  if (state.isReadOnly) return false;
  if (state.isLoadingDetail) return false;
  if (state.hasDetailLoadError) return false;
  return state.hasLoadedDetail;
}

function findLatestWorkOrderSubmission(
  submissions: ReadonlyArray<{ roundNo: number; claimedAmount: string }> | undefined,
): { roundNo: number; claimedAmount: string } | null {
  if (!Array.isArray(submissions) || submissions.length === 0) return null;
  let latest: { roundNo: number; claimedAmount: string } | null = null;
  for (const sub of submissions) {
    const claimed = sub.claimedAmount?.trim() || '';
    if (!claimed) continue;
    if (!latest || sub.roundNo > latest.roundNo) {
      latest = { roundNo: sub.roundNo, claimedAmount: claimed };
    }
  }
  return latest;
}

/**
 * Resolves the effective submission round number, preferring the highest round across the list
 * snapshot and freshly fetched detail without ever regressing to a stale detail.
 */
export function resolveEffectiveWorkOrderRoundNo(
  wo: Pick<CachedFieldOpsWorkOrder, 'latestRoundNo'>,
  detail: WorkOrderDetailClaimedAmountSource | null | undefined,
): number {
  if (!detail) return wo.latestRoundNo;
  const latestSub = findLatestWorkOrderSubmission(detail.submissions);
  const detailRoundNo = Math.max(detail.latestRoundNo ?? 0, latestSub?.roundNo ?? 0);
  return Math.max(wo.latestRoundNo, detailRoundNo);
}

/**
 * Resolves the effective claimed amount for work-order mismatch checks and display, preferring
 * the latest submission (highest roundNo, matching server ORDER BY round_no DESC) from freshly
 * fetched work-order detail when it is at least as recent as the list snapshot, and falling back
 * to `wo.latestClaimedAmount` when detail is unloaded or has no submissions.
 */
export function resolveEffectiveWorkOrderClaimedAmount(
  wo: WorkOrderClaimedAmountSource,
  detail: WorkOrderDetailClaimedAmountSource | null | undefined,
): string | null {
  const listClaimed = wo.latestClaimedAmount?.trim() || null;
  const listRoundNo = wo.latestRoundNo ?? 0;
  if (!detail) return listClaimed;

  const latestSub = findLatestWorkOrderSubmission(detail.submissions);
  if (latestSub) {
    if (latestSub.roundNo >= listRoundNo || listClaimed === null) {
      return latestSub.claimedAmount;
    }
    return listClaimed;
  }

  const detailClaimed = detail.latestClaimedAmount?.trim() || null;
  if (
    detailClaimed !== null &&
    (detail.latestRoundNo === undefined ||
      detail.latestRoundNo >= listRoundNo ||
      listClaimed === null)
  ) {
    return detailClaimed;
  }

  return listClaimed;
}

/**
 * Builds a deterministic confirmation fingerprint binding a manager's mismatch acknowledgment to
 * the exact work order, submission round, agreed amount, claimed amount, and accepted amount.
 * Any change to any of these values automatically invalidates a prior tick.
 */
export function buildWorkOrderMismatchConfirmationKey(input: {
  workOrderId: string;
  roundNo: number;
  agreedAmount: string;
  claimedAmount: string | null;
  acceptedAmount: string;
}): string {
  const norm = (raw: string | null): string | null => {
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = parseDecimalToScaledBigInt(trimmed, 4);
    return parsed !== null ? formatScaledBigInt(parsed, 4) : trimmed;
  };
  return JSON.stringify([
    input.workOrderId,
    input.roundNo,
    norm(input.agreedAmount),
    norm(input.claimedAmount),
    norm(input.acceptedAmount),
  ]);
}

/**
 * Returns true when a fetched detail payload is at least as recent as the existing list snapshot
 * entry (guards against an older in-flight detail overwriting a newer list refresh).
 */
export function isWorkOrderDetailAtLeastAsFresh(
  existing: Pick<CachedFieldOpsWorkOrder, 'latestRoundNo' | 'updatedAt'>,
  detail: Pick<WorkOrderGetApiResult['workOrder'], 'latestRoundNo' | 'updatedAt' | 'submissions'>,
): boolean {
  const latestSub = findLatestWorkOrderSubmission(detail.submissions);
  const detailRoundNo = latestSub
    ? Math.max(detail.latestRoundNo, latestSub.roundNo)
    : detail.latestRoundNo;
  if (detailRoundNo < existing.latestRoundNo) {
    return false;
  }
  if (detailRoundNo === existing.latestRoundNo) {
    const detailUpdatedMs = Date.parse(detail.updatedAt);
    const existingUpdatedMs = Date.parse(existing.updatedAt);
    if (
      !Number.isNaN(detailUpdatedMs) &&
      !Number.isNaN(existingUpdatedMs) &&
      detailUpdatedMs < existingUpdatedMs
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Re-seeds untouched work-order accept form fields from freshly fetched detail so web edits made
 * before submission (e.g., VAT rate, agreed amount, or linked vendor party) are never overwritten
 * by stale list snapshot prefills. Untrusted vendor claimedAmount is never auto-prefilled.
 */
export function reseedWorkOrderAcceptFormFromDetail(
  current: WorkOrderAcceptFormValues,
  dirty: WorkOrderAcceptFormDirty,
  detail: Pick<
    WorkOrderGetApiResult['workOrder'],
    'agreedAmount' | 'currency' | 'vatRate' | 'vendorPartyId'
  >,
  options: { financeEnabled: boolean; locale: Locale },
): WorkOrderAcceptFormValues {
  return {
    amount: dirty.amount
      ? current.amount
      : formatMoneyInputPrefill(detail.agreedAmount, detail.currency, options.locale),
    vatRate: dirty.vatRate ? current.vatRate : detail.vatRate,
    createPayable: dirty.createPayable
      ? current.createPayable
      : options.financeEnabled && detail.currency === 'VND',
    createVendorIfMissing: dirty.createVendorIfMissing
      ? current.createVendorIfMissing
      : detail.vendorPartyId === null,
  };
}

function workOrderSummaryBucket(
  status: CachedWorkOrderStatus,
): 'open' | 'submitted' | 'accepted' | null {
  if (status === 'draft' || status === 'sent' || status === 'revision_requested') return 'open';
  if (status === 'submitted') return 'submitted';
  if (status === 'accepted') return 'accepted';
  return null;
}

function adjustCurrencyTotalMap(
  totals: Record<string, string>,
  oldEntry: { currency: string; amount: string | null } | null,
  newEntry: { currency: string; amount: string | null } | null,
): Record<string, string> {
  const oldScaled =
    oldEntry?.amount ? parseDecimalToScaledBigInt(oldEntry.amount, 4) : null;
  const newScaled =
    newEntry?.amount ? parseDecimalToScaledBigInt(newEntry.amount, 4) : null;

  if (
    oldEntry?.currency === newEntry?.currency &&
    (oldScaled ?? 0n) === (newScaled ?? 0n)
  ) {
    return totals;
  }

  const next: Record<string, string> = { ...totals };
  const applyDelta = (currency: string, delta: bigint) => {
    if (delta === 0n) return;
    const prevScaled = parseDecimalToScaledBigInt(next[currency] ?? '0', 4) ?? 0n;
    const updated = prevScaled + delta;
    next[currency] = formatScaledBigInt(updated < 0n ? 0n : updated, 4);
  };

  if (oldEntry && oldScaled !== null) {
    applyDelta(oldEntry.currency, -oldScaled);
  }
  if (newEntry && newScaled !== null) {
    applyDelta(newEntry.currency, newScaled);
  }
  return next;
}

/**
 * Syncs freshly fetched work-order detail metadata into the in-memory list snapshot (including
 * summary status counts and totals) without copying sensitive detail-only fields (bankInfo,
 * vendorContact, vendorTaxCode, submissions).
 */
export function syncWorkOrderDetailIntoSnapshot(
  snapshot: CachedProjectFieldOpsSnapshot | null,
  detail: WorkOrderGetApiResult['workOrder'],
): CachedProjectFieldOpsSnapshot | null {
  if (!snapshot || snapshot.projectId !== detail.projectId) return snapshot;
  const idx = snapshot.workOrders.findIndex((item) => item.id === detail.id);
  if (idx < 0) return snapshot;
  const existing = snapshot.workOrders[idx]!;

  if (!isWorkOrderDetailAtLeastAsFresh(existing, detail)) {
    return snapshot;
  }

  const latestSub = findLatestWorkOrderSubmission(detail.submissions);
  const detailRoundNo = latestSub
    ? Math.max(detail.latestRoundNo, latestSub.roundNo)
    : detail.latestRoundNo;
  const nextClaimedAmount = resolveEffectiveWorkOrderClaimedAmount(existing, detail);
  const updatedItem: CachedFieldOpsWorkOrder = {
    ...existing,
    vendorName: detail.vendorName,
    vendorKind: detail.vendorKind,
    title: detail.title,
    agreedAmount: detail.agreedAmount,
    currency: detail.currency,
    vatRate: detail.vatRate,
    dueOn: detail.dueOn,
    status: detail.status,
    acceptedAmount: detail.acceptedAmount,
    acceptedVatAmount: detail.acceptedVatAmount,
    payableStatus: detail.payableStatus,
    financeProposalId: detail.financeProposalId,
    latestRoundNo: detailRoundNo,
    latestClaimedAmount: nextClaimedAmount,
    pitReminderRequired: detail.pitReminderRequired,
    hasVendorParty: detail.vendorPartyId !== null,
    budgetLineId: detail.budgetLineId ?? existing.budgetLineId ?? null,
    updatedAt: detail.updatedAt,
  };

  let openCount = snapshot.workOrdersSummary.openCount;
  let submittedCount = snapshot.workOrdersSummary.submittedCount;
  let acceptedCount = snapshot.workOrdersSummary.acceptedCount;
  const oldBucket = workOrderSummaryBucket(existing.status);
  const newBucket = workOrderSummaryBucket(updatedItem.status);
  if (oldBucket !== newBucket) {
    if (oldBucket === 'open') openCount = Math.max(0, openCount - 1);
    else if (oldBucket === 'submitted') submittedCount = Math.max(0, submittedCount - 1);
    else if (oldBucket === 'accepted') acceptedCount = Math.max(0, acceptedCount - 1);

    if (newBucket === 'open') openCount += 1;
    else if (newBucket === 'submitted') submittedCount += 1;
    else if (newBucket === 'accepted') acceptedCount += 1;
  }

  const agreedTotalByCurrency = adjustCurrencyTotalMap(
    snapshot.workOrdersSummary.agreedTotalByCurrency,
    existing.status !== 'cancelled'
      ? { currency: existing.currency, amount: existing.agreedAmount }
      : null,
    updatedItem.status !== 'cancelled'
      ? { currency: updatedItem.currency, amount: updatedItem.agreedAmount }
      : null,
  );
  const acceptedTotalByCurrency = adjustCurrencyTotalMap(
    snapshot.workOrdersSummary.acceptedTotalByCurrency,
    existing.status === 'accepted'
      ? { currency: existing.currency, amount: existing.acceptedAmount }
      : null,
    updatedItem.status === 'accepted'
      ? { currency: updatedItem.currency, amount: updatedItem.acceptedAmount }
      : null,
  );

  const nextWorkOrders = snapshot.workOrders.slice();
  nextWorkOrders[idx] = updatedItem;
  return {
    ...snapshot,
    workOrders: nextWorkOrders,
    workOrdersSummary: {
      ...snapshot.workOrdersSummary,
      openCount,
      submittedCount,
      acceptedCount,
      agreedTotalByCurrency,
      acceptedTotalByCurrency,
    },
  };
}

/**
 * Re-applies any already-loaded work-order details that are newer than a newly arrived list
 * snapshot so an older in-flight list fetch can never revert a fresher inspected detail.
 */
export function reconcileSnapshotWithLoadedWorkOrderDetails(
  snapshot: CachedProjectFieldOpsSnapshot,
  detailById: Readonly<Record<string, WorkOrderGetApiResult['workOrder']>>,
): CachedProjectFieldOpsSnapshot {
  let current = snapshot;
  for (const detail of Object.values(detailById)) {
    if (!detail || detail.projectId !== current.projectId) continue;
    const next = syncWorkOrderDetailIntoSnapshot(current, detail);
    if (next) {
      current = next;
    }
  }
  return current;
}

/**
 * Pure BigInt comparison between agreed, vendor-claimed, and manager-accepted amounts.
 * Flags any discrepancy so an inflated subcontractor claim can never be silently accepted
 * without explicit manager confirmation.
 */
export function checkWorkOrderAmountMismatch(input: {
  agreedAmount: string;
  claimedAmount: string | null | undefined;
  acceptedAmount: string;
}): WorkOrderAmountMismatchCheck {
  const claimed = input.claimedAmount?.trim() || null;
  const acceptedDiffersAgreed = compareDecimalStrings(input.acceptedAmount, input.agreedAmount, 4) !== 0;
  const claimedDiffersAgreed =
    claimed !== null && compareDecimalStrings(claimed, input.agreedAmount, 4) !== 0;
  const acceptedDiffersClaimed =
    claimed !== null && compareDecimalStrings(input.acceptedAmount, claimed, 4) !== 0;
  return {
    hasMismatch: acceptedDiffersAgreed || claimedDiffersAgreed || acceptedDiffersClaimed,
    agreedAmount: input.agreedAmount,
    claimedAmount: claimed,
    acceptedAmount: input.acceptedAmount,
  };
}

/**
 * Best-effort Keychain cache purge when server denies access to a project or tenant scope.
 * Swallows storage errors so a failing Keychain never blocks UI error rendering.
 */
export async function purgeFieldOpsCacheOnError(input: {
  kind: TeamworkErrorKind;
  cache: Pick<
    import('./field-ops-cache.ts').TeamworkFieldOpsCache,
    'removeProject' | 'clearScope'
  >;
  scope: { serverUrl: string; orgId: string; userId: string } | null;
  projectId: string;
}): Promise<'project' | 'scope' | 'none'> {
  if (!input.scope) return 'none';
  try {
    if (input.kind === 'forbidden' || input.kind === 'not-found') {
      await input.cache.removeProject(input.scope, input.projectId);
      return 'project';
    }
    if (input.kind === 'auth' || input.kind === 'module-disabled') {
      await input.cache.clearScope(input.scope);
      return 'scope';
    }
  } catch {
    // Best-effort purge: never propagate SecureStore rejection to callers.
  }
  return 'none';
}

export interface FieldOpsActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  hasAnyBusy(): boolean;
  lockedKeys(): ReadonlySet<string>;
}

export function createFieldOpsActionLock(): FieldOpsActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key: string): void {
      active.delete(key.trim());
    },
    hasAnyBusy(): boolean {
      return active.size > 0;
    },
    lockedKeys(): ReadonlySet<string> {
      return new Set(active);
    },
  };
}

// ============================================================================
// Pure BigInt decimal-string money & quantity arithmetic (ZERO JS float math)
// ============================================================================

const DECIMAL_SIGNED_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;
const POSITIVE_MONEY_4_RE =
  /^(?:0\.(?:[1-9]\d{0,3}|0[1-9]\d{0,2}|00[1-9]\d?|000[1-9])|[1-9]\d{0,13}(?:\.\d{1,4})?)$/;
const POSITIVE_WORK_ORDER_MONEY_4_RE =
  /^(?:0\.(?:[1-9]\d{0,3}|0[1-9]\d{0,2}|00[1-9]\d?|000[1-9])|[1-9]\d{0,11}(?:\.\d{1,4})?)$/;
const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;
const VND_DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const VND_COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const VND_INT_ZERO_FRAC_RE = /^(\d{1,14})(?:\.0{1,4})?$/;
const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;
const POSITIVE_FX_RATE_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,9}(?:\.\d{1,6})?)$/;
const ACCOUNT_CODE_RE = /^[0-9]{3,10}(?:\.[A-Z0-9]{1,20})?$/;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pow10BigInt(digits: number): bigint {
  let factor = 1n;
  for (let i = 0; i < digits; i += 1) {
    factor *= 10n;
  }
  return factor;
}

/**
 * Parses a decimal string into a scaled BigInt (`10^scaleDigits`) using half-up rounding if extra decimals exist.
 * Never converts monetary or quantity strings through JS floating-point `number`.
 */
export function parseDecimalToScaledBigInt(raw: string, scaleDigits = 4): bigint | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = DECIMAL_SIGNED_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  const factor = pow10BigInt(scaleDigits);

  let scaledFrac = 0n;
  if (fracPart.length === 0) {
    scaledFrac = 0n;
  } else if (fracPart.length <= scaleDigits) {
    scaledFrac = BigInt(fracPart.padEnd(scaleDigits, '0'));
  } else {
    const head = fracPart.slice(0, scaleDigits);
    const nextDigit = fracPart.charCodeAt(scaleDigits) - 48;
    scaledFrac = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
  }

  return sign * (BigInt(intPart) * factor + scaledFrac);
}

/**
 * Formats a scaled BigInt (`10^scaleDigits`) back to a normalized decimal string (trimming trailing fractional zeros).
 */
export function formatScaledBigInt(scaled: bigint, scaleDigits = 4): string {
  if (scaled === 0n) return '0';
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const factor = pow10BigInt(scaleDigits);
  const intPart = abs / factor;
  const fracPart = abs % factor;
  const sign = negative ? '-' : '';
  if (fracPart === 0n) {
    return `${sign}${intPart.toString()}`;
  }
  const fracText = fracPart.toString().padStart(scaleDigits, '0').replace(/0+$/, '');
  return `${sign}${intPart.toString()}.${fracText}`;
}

export function compareDecimalStrings(a: string, b: string, scaleDigits = 4): -1 | 0 | 1 | null {
  const left = parseDecimalToScaledBigInt(a, scaleDigits);
  const right = parseDecimalToScaledBigInt(b, scaleDigits);
  if (left === null || right === null) return null;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function sumDecimalMoneyStrings(values: readonly string[]): string {
  let total = 0n;
  for (const raw of values) {
    const parsed = parseDecimalToScaledBigInt(raw, 4);
    if (parsed !== null) total += parsed;
  }
  return formatScaledBigInt(total, 4);
}

export function subtractDecimalStrings(
  a: string,
  b: string,
  scaleDigits = 4,
): string | null {
  const left = parseDecimalToScaledBigInt(a, scaleDigits);
  const right = parseDecimalToScaledBigInt(b, scaleDigits);
  if (left === null || right === null) return null;
  return formatScaledBigInt(left - right, scaleDigits);
}

/**
 * Exact BigInt multiplication of material quantity (scale 10^6) and unit cost (scale 10^4),
 * rounded half-up to 4 decimal places. Zero JS Number float math.
 */
export function multiplyQtyByUnitCost(quantityRaw: string, unitCostRaw: string): string | null {
  const qty = parseDecimalToScaledBigInt(quantityRaw, 6);
  const unitCost = parseDecimalToScaledBigInt(unitCostRaw, 4);
  if (qty === null || unitCost === null || qty < 0n || unitCost < 0n) return null;
  // product has scale 10^10; divide by 10^6 with half-up rounding to get scale 10^4.
  const product = qty * unitCost;
  const divisor = 1_000_000n;
  const rounded = (product + divisor / 2n) / divisor;
  return formatScaledBigInt(rounded, 4);
}

/**
 * Exact BigInt VAT and gross total preview for subcontractor work order acceptance.
 * Mirrors server currency rounding: 0 decimals for VND, 2 decimals for FX VAT.
 */
export function computeWorkOrderVatAndGross(
  netRaw: string,
  vatRate: CachedWorkOrderVatRate,
  currency: CachedFieldOpsCurrency = 'VND',
  locale: Locale = 'vi',
): { net: string; vat: string; gross: string } | null {
  const normalized = normalizeMoneyInputForCurrency(netRaw, currency, false, 12, locale);
  const netScaled = normalized ? parseDecimalToScaledBigInt(normalized, 4) : null;
  if (netScaled === null || netScaled <= 0n) return null;
  const ratePct =
    vatRate === '10%' ? 10n : vatRate === '8%' ? 8n : vatRate === '5%' ? 5n : 0n;

  if (currency === 'VND') {
    // Mirror modules/projects/src/work-orders.ts: round net to 0 decimals, then single half-up round of VAT to 0 decimals.
    // roundedNet is in scale 10^4 so roundedNet * ratePct is in scale 10^6; divide by 10^6 half-up to get whole VND.
    const roundedNet = ((netScaled + 5_000n) / 10_000n) * 10_000n;
    const vatWhole = (roundedNet * ratePct + 500_000n) / 1_000_000n;
    const roundedVat = vatWhole * 10_000n;
    return {
      net: formatScaledBigInt(roundedNet, 4),
      vat: formatScaledBigInt(roundedVat, 4),
      gross: formatScaledBigInt(roundedNet + roundedVat, 4),
    };
  }

  // Foreign currency (USD / EUR): mirror modules/projects/src/work-orders.ts with a single half-up round to 2 decimals.
  // netScaled is in scale 10^4 so netScaled * ratePct is in scale 10^6; divide by 10^4 half-up to get cents (scale 10^2).
  const vatCents = (netScaled * ratePct + 5_000n) / 10_000n;
  const roundedVat = vatCents * 100n;
  return {
    net: formatScaledBigInt(netScaled, 4),
    vat: formatScaledBigInt(roundedVat, 4),
    gross: formatScaledBigInt(netScaled + roundedVat, 4),
  };
}

/**
 * Formats a server decimal string for clean editable TextInput prefill in the active locale
 * (e.g., VND '5000000.0000' -> '5000000'; FX '125.1250' -> '125,125' in vi or '125.125' in en).
 */
export function formatMoneyInputPrefill(
  raw: string | null | undefined,
  currency: CachedFieldOpsCurrency = 'VND',
  locale: Locale = 'vi',
): string {
  if (!raw) return '';
  const parsed = parseDecimalToScaledBigInt(raw, 4);
  if (parsed === null) return raw.trim();
  if (currency === 'VND') {
    const rounded = ((parsed + 5_000n) / 10_000n) * 10_000n;
    return formatScaledBigInt(rounded, 4);
  }
  const canonical = formatScaledBigInt(parsed, 4);
  return locale === 'vi' ? canonical.replace('.', ',') : canonical;
}

/**
 * Formats a server decimal quantity string for editable TextInput prefill in the active locale
 * (e.g., '12.125000' -> '12,125' in vi so it round-trips cleanly through Vietnamese decimal validation).
 */
export function formatQuantityInputPrefill(
  raw: string | null | undefined,
  locale: Locale = 'vi',
): string {
  const canonical = formatQuantityCompact(raw);
  return locale === 'vi' ? canonical.replace('.', ',') : canonical;
}

/**
 * Formats a decimal quantity string compactly without floating-point conversion.
 */
export function formatQuantityCompact(raw: string | null | undefined): string {
  if (!raw) return '0';
  const trimmed = raw.trim();
  const parsed = parseDecimalToScaledBigInt(trimmed, 6);
  if (parsed === null) return trimmed;
  return formatScaledBigInt(parsed, 6);
}

// ============================================================================
// Contract-aligned validators (Hermes-safe, ASCII control-char check, zero \p{})
// ============================================================================

function hasDisallowedControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type TextValidationResult =
  | { ok: true; value: string }
  | { ok: false; reason: 'empty' | 'too_long' | 'control_chars'; max?: number };

export function validateRequiredText(raw: string, maxLen: number): TextValidationResult {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'empty' };
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long', max: maxLen };
  return { ok: true, value: trimmed };
}

export function validateOptionalText(
  raw: string,
  maxLen: number,
): { ok: true; value: string | undefined } | { ok: false; reason: 'too_long' | 'control_chars'; max?: number } {
  if (hasDisallowedControlChars(raw)) return { ok: false, reason: 'control_chars' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };
  if (trimmed.length > maxLen) return { ok: false, reason: 'too_long', max: maxLen };
  return { ok: true, value: trimmed };
}

function normalizeLocaleDecimalString(
  raw: string,
  locale: Locale,
  re: RegExp,
): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  // Reject ambiguous dot-grouped inputs in Vietnamese so "1.500" (meaning 1500) is never sent as 1.5.
  if (locale === 'vi' && VND_DOT_GROUPED_RE.test(cleaned)) {
    return null;
  }

  // Reject mixed separators (e.g. "1.500,25" or "1,500.25") rather than guessing.
  if (cleaned.includes('.') && cleaned.includes(',')) {
    return null;
  }

  // In English, comma is never a decimal separator (reject e.g. "2,5" or "1,500").
  if (locale === 'en' && cleaned.includes(',')) {
    return null;
  }

  // Normalize comma decimal separator strictly for Vietnamese (iOS decimal pad: "2,5" -> "2.5").
  let normalized = cleaned;
  if (locale === 'vi' && cleaned.includes(',')) {
    const parts = cleaned.split(',');
    if (parts.length !== 2) return null;
    normalized = `${parts[0]}.${parts[1]}`;
  }

  return re.test(normalized) ? normalized : null;
}

function normalizeMoneyInputForCurrency(
  raw: string,
  currency: CachedFieldOpsCurrency | undefined,
  allowZero: boolean,
  maxIntDigits: 12 | 14 = 14,
  locale: Locale = 'vi',
): string | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  if (currency === 'VND') {
    let digits: string | null = null;
    if (VND_DOT_GROUPED_RE.test(cleaned)) {
      if (locale !== 'vi') return null;
      digits = cleaned.replace(/\./g, '');
    } else if (VND_COMMA_GROUPED_RE.test(cleaned)) {
      if (locale !== 'en') return null;
      digits = cleaned.replace(/,/g, '');
    } else {
      const m = VND_INT_ZERO_FRAC_RE.exec(cleaned);
      if (m?.[1]) {
        digits = m[1].replace(/^0+(?=\d)/, '');
      }
    }
    if (!digits) return null;
    if (digits.length > maxIntDigits) return null;
    if (!allowZero && digits === '0') return null;
    return digits;
  }

  const re = allowZero
    ? NON_NEGATIVE_MONEY_4_RE
    : maxIntDigits === 12
      ? POSITIVE_WORK_ORDER_MONEY_4_RE
      : POSITIVE_MONEY_4_RE;
  return normalizeLocaleDecimalString(cleaned, locale, re);
}

export function validatePositiveMoneyInput(
  raw: string,
  currency?: CachedFieldOpsCurrency,
  options?: { maxIntDigits?: 12 | 14; locale?: Locale },
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeMoneyInputForCurrency(
    raw,
    currency,
    false,
    options?.maxIntDigits ?? 14,
    options?.locale ?? 'vi',
  );
  if (!normalized) return { ok: false, reason: 'invalid' };
  return { ok: true, value: normalized };
}

/**
 * Validates material unitCost matching zProjectMaterialUnitCostInput (0..4 decimals in all currencies, including VND).
 */
export function validateMaterialUnitCostInput(
  raw: string,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeLocaleDecimalString(raw, locale, NON_NEGATIVE_MONEY_4_RE);
  if (!normalized) return { ok: false, reason: 'invalid' };
  return { ok: true, value: normalized };
}

export function validatePositiveQuantityInput(
  raw: string,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeLocaleDecimalString(raw, locale, POSITIVE_QTY_6_RE);
  if (!normalized) return { ok: false, reason: 'invalid' };
  return { ok: true, value: normalized };
}

export function validateFieldOpsExchangeRate(
  raw: string,
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = normalizeLocaleDecimalString(raw, locale, POSITIVE_FX_RATE_6_RE);
  if (!normalized) return { ok: false, reason: 'invalid' };
  return { ok: true, value: normalized };
}

export function validateAccountCodeInput(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const normalized = raw.trim().toUpperCase();
  if (!ACCOUNT_CODE_RE.test(normalized)) return { ok: false, reason: 'invalid' };
  return { ok: true, value: normalized };
}

export function validateLocalDateYmd(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim();
  const match = YMD_RE.exec(trimmed);
  if (!match) return { ok: false, reason: 'invalid' };
  const year = parseInt(match[1] ?? '0', 10);
  const month = parseInt(match[2] ?? '0', 10);
  const day = parseInt(match[3] ?? '0', 10);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { ok: false, reason: 'invalid' };
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: trimmed };
}

// ============================================================================
// Label & tone helpers
// ============================================================================

export function workOrderStatusLabelKey(status: CachedWorkOrderStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'teamwork.fieldOps.wo.status.draft';
    case 'sent':
      return 'teamwork.fieldOps.wo.status.sent';
    case 'submitted':
      return 'teamwork.fieldOps.wo.status.submitted';
    case 'revision_requested':
      return 'teamwork.fieldOps.wo.status.revisionRequested';
    case 'accepted':
      return 'teamwork.fieldOps.wo.status.accepted';
    case 'cancelled':
      return 'teamwork.fieldOps.wo.status.cancelled';
  }
}

export function workOrderStatusTone(
  status: CachedWorkOrderStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (status) {
    case 'accepted':
      return 'success';
    case 'submitted':
    case 'revision_requested':
      return 'warn';
    case 'cancelled':
      return 'danger';
    default:
      return 'info';
  }
}

export function workOrderPayableLabelKey(status: CachedWorkOrderPayableStatus): MessageKey {
  switch (status) {
    case 'proposal_pending':
      return 'teamwork.fieldOps.wo.payable.proposalPending';
    case 'manual_recorded':
      return 'teamwork.fieldOps.wo.payable.manualRecorded';
    default:
      return 'teamwork.fieldOps.wo.payable.none';
  }
}

export function cashAdvanceStatusLabelKey(status: CachedCashAdvanceStatus): MessageKey {
  switch (status) {
    case 'open':
      return 'teamwork.fieldOps.ca.status.open';
    case 'partially_settled':
      return 'teamwork.fieldOps.ca.status.partiallySettled';
    case 'settled':
      return 'teamwork.fieldOps.ca.status.settled';
    case 'cancelled':
      return 'teamwork.fieldOps.ca.status.cancelled';
  }
}

export function cashAdvanceStatusTone(
  status: CachedCashAdvanceStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (status) {
    case 'settled':
      return 'success';
    case 'partially_settled':
      return 'warn';
    case 'cancelled':
      return 'danger';
    default:
      return 'info';
  }
}

export function cashAdvanceProposalStatusLabelKey(
  status: CachedCashAdvanceProposalStatus,
): MessageKey {
  switch (status) {
    case 'pending':
      return 'teamwork.fieldOps.financeStatus.pending';
    case 'approved':
      return 'teamwork.fieldOps.financeStatus.approved';
    case 'executed':
      return 'teamwork.fieldOps.financeStatus.executed';
    case 'rejected':
      return 'teamwork.fieldOps.financeStatus.rejected';
    case 'failed':
      return 'teamwork.fieldOps.financeStatus.failed';
    case 'cancelled':
      return 'teamwork.fieldOps.financeStatus.cancelled';
    case 'expired':
      return 'teamwork.fieldOps.financeStatus.expired';
  }
}

export function materialStatusLabelKey(status: CachedMaterialStatus): MessageKey {
  switch (status) {
    case 'issued':
      return 'teamwork.fieldOps.mat.status.issued';
    case 'partially_returned':
      return 'teamwork.fieldOps.mat.status.partiallyReturned';
    case 'fully_returned':
      return 'teamwork.fieldOps.mat.status.fullyReturned';
    case 'voided':
      return 'teamwork.fieldOps.mat.status.voided';
  }
}

export function materialStatusTone(
  status: CachedMaterialStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (status) {
    case 'issued':
      return 'info';
    case 'partially_returned':
      return 'warn';
    case 'fully_returned':
      return 'success';
    case 'voided':
      return 'danger';
  }
}

export function materialSourceLabelKey(source: CachedMaterialSourceKind): MessageKey {
  return source === 'finance_stock'
    ? 'teamwork.fieldOps.mat.source.financeStock'
    : 'teamwork.fieldOps.mat.source.manual';
}

// ============================================================================
// Error normalization & Step-Up MFA wrapper
// ============================================================================

export function normalizeFieldOpsError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (isMfaRequired(error) || isStepUpRequired(error)) {
    onKernelError?.(error);
    return { ok: false, kind: 'mfa', code, message };
  }
  if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
    onKernelError?.(error);
    return { ok: false, kind: 'auth', code, message };
  }
  if (
    code === 'MODULE_OFF' ||
    code === 'MODULE_DISABLED' ||
    (status === 404 && (code === 'NOT_ENABLED' || code === 'APP_DISABLED'))
  ) {
    return { ok: false, kind: 'module-disabled', code, message };
  }
  if (status === 403 || code === 'FORBIDDEN' || code === 'ROLE_FORBIDDEN' || code === 'NOT_ELIGIBLE') {
    return { ok: false, kind: 'forbidden', code, message };
  }
  if (status === 404 || code === 'NOT_FOUND') {
    return { ok: false, kind: 'not-found', code, message };
  }
  if (
    status === 409 ||
    code === 'CONFLICT' ||
    code === 'STALE_REVISION' ||
    code === 'REVISION_MISMATCH' ||
    code === 'INVALID_STATE' ||
    code === 'INSUFFICIENT_STOCK'
  ) {
    return { ok: false, kind: 'conflict', code, message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message };
  }
  return { ok: false, kind: 'generic', code, message };
}

async function runWithStepUp<T>(input: {
  stepUp: StepUpGate;
  prompt: string;
  action: () => Promise<T>;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<T>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const stepped = await input.stepUp.run(input.prompt, input.action);
    if (!stepped.ok) {
      if (stepped.reason === 'biometric' || stepped.reason === 'server-mfa-cancelled') {
        return { ok: false, kind: 'step-up-cancelled', code: stepped.reason, message: null };
      }
      if (stepped.reason === 'server-mfa-account-mismatch') {
        return {
          ok: false,
          kind: 'step-up-account-mismatch',
          code: stepped.reason,
          message: null,
        };
      }
      if (stepped.reason === 'server-mfa-failed') {
        return { ok: false, kind: 'step-up-failed', code: stepped.reason, message: null };
      }
      return { ok: false, kind: 'mfa', code: 'STEP_UP_REQUIRED', message: null };
    }
    return { ok: true, value: stepped.value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

// ============================================================================
// Server Loaders (read-only; zero AI auto-spend on mount)
// ============================================================================

export async function loadProjectFieldOpsFromServer(input: {
  client: FieldOpsClient;
  projectId: string;
  projectName: string;
  savedAt?: number;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsLoadOutcome> {
  const savedAt = input.savedAt ?? Date.now();

  async function fetchAllWorkOrders(): Promise<WorkOrderListApiResult> {
    const first = await input.client.projects.workOrders.list({
      projectId: input.projectId,
      limit: FIELD_OPS_LIST_LIMIT,
      offset: 0,
    });
    const allItems = [...first.items];
    let page = 1;
    while (allItems.length < first.total && page < FIELD_OPS_MAX_LIVE_PAGES) {
      const next = await input.client.projects.workOrders.list({
        projectId: input.projectId,
        limit: FIELD_OPS_LIST_LIMIT,
        offset: allItems.length,
      });
      if (next.items.length === 0) break;
      allItems.push(...next.items);
      page += 1;
    }
    return { ...first, items: allItems };
  }

  async function fetchAllCashAdvances(): Promise<CashAdvanceListApiResult> {
    const first = await input.client.projects.cashAdvances.list({
      projectId: input.projectId,
      limit: FIELD_OPS_LIST_LIMIT,
      offset: 0,
    });
    const allItems = [...first.items];
    let hasMore = first.hasMore;
    let page = 1;
    while (hasMore && allItems.length < first.totalCount && page < FIELD_OPS_MAX_LIVE_PAGES) {
      const next = await input.client.projects.cashAdvances.list({
        projectId: input.projectId,
        limit: FIELD_OPS_LIST_LIMIT,
        offset: allItems.length,
      });
      if (next.items.length === 0) break;
      allItems.push(...next.items);
      hasMore = next.hasMore;
      page += 1;
    }
    return { ...first, items: allItems, hasMore: allItems.length < first.totalCount };
  }

  async function fetchAllMaterials(): Promise<MaterialListApiResult> {
    const first = await input.client.projects.materials.list({
      projectId: input.projectId,
      limit: FIELD_OPS_LIST_LIMIT,
      offset: 0,
    });
    const allItems = [...first.items];
    let hasMore = first.hasMore;
    let page = 1;
    while (hasMore && allItems.length < first.totalCount && page < FIELD_OPS_MAX_LIVE_PAGES) {
      const next = await input.client.projects.materials.list({
        projectId: input.projectId,
        limit: FIELD_OPS_LIST_LIMIT,
        offset: allItems.length,
      });
      if (next.items.length === 0) break;
      allItems.push(...next.items);
      hasMore = next.hasMore;
      page += 1;
    }
    return { ...first, items: allItems, hasMore: allItems.length < first.totalCount };
  }

  const [woRes, caRes, matRes] = await Promise.allSettled([
    fetchAllWorkOrders(),
    fetchAllCashAdvances(),
    fetchAllMaterials(),
  ]);

  const failures: Array<{ ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null }> = [];
  if (woRes.status === 'rejected') failures.push(normalizeFieldOpsError(woRes.reason, input.onKernelError));
  if (caRes.status === 'rejected') failures.push(normalizeFieldOpsError(caRes.reason, input.onKernelError));
  if (matRes.status === 'rejected') failures.push(normalizeFieldOpsError(matRes.reason, input.onKernelError));

  // Hard session / MFA / module failures abort immediately.
  const hardFailure = failures.find(
    (f) => f.kind === 'auth' || f.kind === 'mfa' || f.kind === 'module-disabled',
  );
  if (hardFailure && failures.length === 3) {
    return hardFailure;
  }
  if (failures.length === 3) {
    const first = failures[0];
    return first ?? { ok: false, kind: 'generic', code: null, message: null };
  }
  const authOrMfa = failures.find((f) => f.kind === 'auth' || f.kind === 'mfa');
  if (authOrMfa) return authOrMfa;

  const woData = woRes.status === 'fulfilled' ? woRes.value : null;
  const caData = caRes.status === 'fulfilled' ? caRes.value : null;
  const matData = matRes.status === 'fulfilled' ? matRes.value : null;

  const liveFinanceByAdvanceId = new Map<
    string,
    {
      financeAdvanceStatus: string | null;
      financeAdvanceCurrency: string | null;
      financeAdvanceProposalStatus: CachedCashAdvanceProposalStatus | null;
    }
  >();
  let liveFinanceEnabled: boolean | null = null;
  let detectedBookCurrency: string | null = null;

  if (caData && caData.items.length > 0) {
    for (let start = 0; start < caData.items.length; start += FIELD_OPS_LIVE_FINANCE_MAX) {
      const batch = caData.items.slice(start, start + FIELD_OPS_LIVE_FINANCE_MAX).map((i) => i.id);
      try {
        const live = await input.client.projects.cashAdvances.liveFinanceStatus({
          projectId: input.projectId,
          advanceIds: batch,
        });
        liveFinanceEnabled = live.financeEnabled;
        for (const row of live.items) {
          if (!detectedBookCurrency && row.financeAdvanceCurrency) {
            detectedBookCurrency = row.financeAdvanceCurrency;
          }
          liveFinanceByAdvanceId.set(row.advanceId, {
            financeAdvanceStatus: row.financeAdvanceStatus,
            financeAdvanceCurrency: row.financeAdvanceCurrency,
            financeAdvanceProposalStatus: row.financeAdvanceProposalStatus,
          });
        }
      } catch (error) {
        const normalized = normalizeFieldOpsError(error, input.onKernelError);
        if (normalized.kind === 'auth' || normalized.kind === 'mfa') {
          return normalized;
        }
        break;
      }
    }
  }

  // Keep all paged live items in memory; Keychain cache bounds are applied inside field-ops-cache.ts on saveProject.
  const workOrders: CachedFieldOpsWorkOrder[] = (woData?.items ?? []).map((item) => ({
    id: item.id,
    projectId: item.projectId,
    vendorName: item.vendorName,
    vendorKind: item.vendorKind,
    title: item.title,
    agreedAmount: item.agreedAmount,
    currency: item.currency,
    vatRate: item.vatRate,
    dueOn: item.dueOn,
    status: item.status,
    acceptedAmount: item.acceptedAmount,
    acceptedVatAmount: item.acceptedVatAmount,
    payableStatus: item.payableStatus,
    financeProposalId: item.financeProposalId,
    latestRoundNo: item.latestRoundNo,
    latestClaimedAmount: item.latestClaimedAmount,
    pitReminderRequired: item.pitReminderRequired,
    hasVendorParty: item.vendorPartyId !== null,
    budgetLineId: item.budgetLineId ?? null,
    updatedAt: item.updatedAt,
  }));

  const cashAdvances: CachedFieldOpsCashAdvance[] = (caData?.items ?? []).map((item) => {
    const live = liveFinanceByAdvanceId.get(item.id);
    return {
      id: item.id,
      projectId: item.projectId,
      recipientName: item.recipientName,
      advanceDate: item.advanceDate,
      dueDate: item.dueDate,
      amount: item.amount,
      settledExpenseAmount: item.settledExpenseAmount,
      returnedCashAmount: item.returnedCashAmount,
      overspendReimbursedAmount: item.overspendReimbursedAmount,
      openRemainingAmount: item.openRemainingAmount,
      currency: item.currency,
      purpose: item.purpose,
      status: item.status,
      isOverdue: item.isOverdue,
      financeAdvanceId: item.financeAdvanceId,
      financeAdvanceProposalId: item.financeAdvanceProposalId,
      financeAdvanceStatus: live?.financeAdvanceStatus ?? null,
      financeAdvanceCurrency: live?.financeAdvanceCurrency ?? null,
      financeAdvanceProposalStatus: live?.financeAdvanceProposalStatus ?? null,
      settlementCount: item.settlementCount,
      unbridgedReceiptCount: item.unbridgedReceiptCount,
      unbridgedCashReturnCount: item.unbridgedCashReturnCount,
      hasRecipientParty: item.recipientPartyId !== null,
      canManage: item.canManage,
      budgetLineId: item.budgetLineId ?? null,
      updatedAt: item.updatedAt,
    };
  });

  const materials: CachedFieldOpsMaterial[] = (matData?.items ?? []).map((item) => ({
    id: item.id,
    projectId: item.projectId,
    sourceKind: item.sourceKind,
    itemCode: item.itemCode,
    itemName: item.itemName,
    unit: item.unit,
    issuedOn: item.issuedOn,
    quantity: item.quantity,
    returnedQuantity: item.returnedQuantity,
    netQuantity: item.netQuantity,
    unitCost: item.unitCost,
    unitCostProvisional: item.unitCostProvisional,
    netCostAmount: item.netCostAmount,
    currency: item.currency,
    status: item.status,
    returnCount: item.returnCount,
    canManage: item.canManage,
    budgetLineId: item.budgetLineId ?? null,
    updatedAt: item.updatedAt,
  }));

  const projectCurrency: CachedFieldOpsCurrency =
    caData?.projectCurrency ?? matData?.projectCurrency ?? 'VND';
  const canManage = Boolean(caData?.canManageProject || matData?.canManageProject);
  // Never OR with canManage: archived projects keep canManageProject=true while canWrite=false.
  const canWrite = Boolean(caData?.canWrite || matData?.canWrite);
  const canDirectStockWrite = Boolean(matData?.canDirectStockWrite);
  const financeEnabled = Boolean(liveFinanceEnabled ?? woData?.financeEnabled ?? false);

  // If no advance is linked to Finance yet, resolve the tenant's true bookCurrency best-effort from financeCatalog.
  if (!detectedBookCurrency && financeEnabled) {
    try {
      const catProbe = await input.client.projects.materials.financeCatalog({
        projectId: input.projectId,
      });
      if (catProbe.bookCurrency) {
        detectedBookCurrency = catProbe.bookCurrency;
      }
    } catch {
      // Best-effort bookCurrency discovery; fall back to null if unavailable.
    }
  }

  const snapshot: CachedProjectFieldOpsSnapshot = {
    projectId: input.projectId,
    projectName: input.projectName,
    projectCurrency,
    bookCurrency: detectedBookCurrency,
    savedAt,
    canManage,
    canWrite,
    canDirectStockWrite,
    financeEnabled,
    workOrders,
    workOrdersTotal: woData?.total ?? workOrders.length,
    workOrdersSummary: woData?.summary ?? {
      totalCount: workOrders.length,
      openCount: 0,
      submittedCount: 0,
      acceptedCount: 0,
      agreedTotalByCurrency: {},
      acceptedTotalByCurrency: {},
    },
    workOrdersTruncated: Boolean(woData && woData.total > workOrders.length),
    cashAdvances,
    cashAdvancesTotal: caData?.totalCount ?? cashAdvances.length,
    cashAdvancesSummary: caData?.summary ?? {
      totalAdvancedAmount: '0',
      totalSettledExpenseAmount: '0',
      totalReturnedCashAmount: '0',
      totalOverspendAmount: '0',
      openAdvanceAmount: '0',
      openAdvanceCount: 0,
      overdueOpenCount: 0,
    },
    cashAdvancesTruncated: Boolean(
      caData && (caData.hasMore || caData.totalCount > cashAdvances.length),
    ),
    materials,
    materialsTotal: matData?.totalCount ?? materials.length,
    materialsSummary: matData?.summary ?? {
      totalIssuedCount: materials.length,
      activeIssueCount: 0,
      totalNetCostAmount: '0',
      provisionalCount: 0,
      hasProvisionalCost: false,
      manualCount: 0,
      financeStockCount: 0,
    },
    materialsTruncated: Boolean(
      matData && (matData.hasMore || matData.totalCount > materials.length),
    ),
  };

  return {
    ok: true,
    value: snapshot,
    partial: failures.length > 0,
    partialFailureCount: failures.length,
    sectionErrors: {
      workOrders: woRes.status === 'rejected',
      cashAdvances: caRes.status === 'rejected',
      materials: matRes.status === 'rejected',
    },
  };
}

/**
 * Merges a partial server snapshot with an existing cached/in-memory snapshot so failed sections
 * retain their previously valid items and summaries instead of being overwritten with empty lists.
 */
export function mergePartialFieldOpsSnapshot(
  previous: CachedProjectFieldOpsSnapshot | null,
  incoming: CachedProjectFieldOpsSnapshot,
  sectionErrors: FieldOpsSectionErrors,
): CachedProjectFieldOpsSnapshot {
  if (!previous || previous.projectId !== incoming.projectId) return incoming;
  const bothCurrencySourcesFailed = sectionErrors.cashAdvances && sectionErrors.materials;
  const bothFinanceFlagSourcesFailed = sectionErrors.workOrders && sectionErrors.cashAdvances;
  return {
    ...incoming,
    projectCurrency: bothCurrencySourcesFailed
      ? previous.projectCurrency
      : incoming.projectCurrency,
    bookCurrency: incoming.bookCurrency ?? previous.bookCurrency,
    canManage: bothCurrencySourcesFailed ? previous.canManage : incoming.canManage,
    canWrite: bothCurrencySourcesFailed ? previous.canWrite : incoming.canWrite,
    canDirectStockWrite: sectionErrors.materials
      ? previous.canDirectStockWrite
      : incoming.canDirectStockWrite,
    financeEnabled: bothFinanceFlagSourcesFailed
      ? previous.financeEnabled
      : incoming.financeEnabled,
    workOrders: sectionErrors.workOrders ? previous.workOrders : incoming.workOrders,
    workOrdersTotal: sectionErrors.workOrders ? previous.workOrdersTotal : incoming.workOrdersTotal,
    workOrdersSummary: sectionErrors.workOrders
      ? previous.workOrdersSummary
      : incoming.workOrdersSummary,
    workOrdersTruncated: sectionErrors.workOrders
      ? previous.workOrdersTruncated
      : incoming.workOrdersTruncated,
    cashAdvances: sectionErrors.cashAdvances ? previous.cashAdvances : incoming.cashAdvances,
    cashAdvancesTotal: sectionErrors.cashAdvances
      ? previous.cashAdvancesTotal
      : incoming.cashAdvancesTotal,
    cashAdvancesSummary: sectionErrors.cashAdvances
      ? previous.cashAdvancesSummary
      : incoming.cashAdvancesSummary,
    cashAdvancesTruncated: sectionErrors.cashAdvances
      ? previous.cashAdvancesTruncated
      : incoming.cashAdvancesTruncated,
    materials: sectionErrors.materials ? previous.materials : incoming.materials,
    materialsTotal: sectionErrors.materials ? previous.materialsTotal : incoming.materialsTotal,
    materialsSummary: sectionErrors.materials
      ? previous.materialsSummary
      : incoming.materialsSummary,
    materialsTruncated: sectionErrors.materials
      ? previous.materialsTruncated
      : incoming.materialsTruncated,
  };
}

export async function loadWorkOrderDetailFromServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  projectId: string;
  workOrderId: string;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<WorkOrderGetApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const value = await input.client.projects.workOrders.get({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

export async function loadMaterialFinanceCatalogFromServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  projectId: string;
  search?: string;
  warehouseId?: string;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<MaterialFinanceCatalogApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const trimmedSearch = input.search?.trim();
  const trimmedWh = input.warehouseId?.trim();
  try {
    const value = await input.client.projects.materials.financeCatalog({
      projectId: input.projectId,
      ...(trimmedSearch ? { search: trimmedSearch } : {}),
      ...(trimmedWh ? { warehouseId: trimmedWh } : {}),
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

// ============================================================================
// Work Orders Mutations (R1 + on-demand AI audit + Step-Up for Finance handoff)
// ============================================================================

export async function acceptWorkOrderOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  workOrderId: string;
  currency?: CachedFieldOpsCurrency;
  acceptedAmount?: string;
  vatRate?: CachedWorkOrderVatRate;
  deductibleVat?: boolean;
  incurredOn?: string;
  billable?: boolean;
  budgetLineId?: string | null;
  decisionNote?: string;
  createFinancePayableProposal: boolean;
  createVendorPartyIfMissing?: boolean;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<WorkOrderAcceptApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  let validAmount: string | undefined;
  if (input.acceptedAmount !== undefined && input.acceptedAmount.trim().length > 0) {
    const check = validatePositiveMoneyInput(input.acceptedAmount, input.currency, {
      maxIntDigits: 12,
      locale: input.locale,
    });
    if (!check.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
    }
    validAmount = check.value;
  }
  let validDate: string | undefined;
  if (input.incurredOn !== undefined && input.incurredOn.trim().length > 0) {
    const dateCheck = validateLocalDateYmd(input.incurredOn);
    if (!dateCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
    }
    validDate = dateCheck.value;
  }
  const noteCheck = validateOptionalText(input.decisionNote ?? '', MAX_WORK_ORDER_DECISION_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  const execute = () =>
    input.client.projects.workOrders.accept({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      ...(validAmount ? { acceptedAmount: validAmount } : {}),
      ...(input.vatRate ? { vatRate: input.vatRate } : {}),
      deductibleVat: input.deductibleVat === true,
      ...(validDate ? { incurredOn: validDate } : {}),
      billable: input.billable === true,
      ...(input.budgetLineId !== undefined ? { budgetLineId: input.budgetLineId } : {}),
      ...(noteCheck.value !== undefined ? { decisionNote: noteCheck.value } : {}),
      createFinancePayableProposal: input.createFinancePayableProposal,
      createVendorPartyIfMissing: input.createVendorPartyIfMissing === true,
      idempotencyKey,
    });

  if (input.createFinancePayableProposal) {
    return runWithStepUp({
      stepUp: input.stepUp,
      prompt: input.stepUpPrompt,
      action: execute,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
    });
  }
  try {
    return { ok: true, value: await execute() };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

export async function requestWorkOrderRevisionOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  workOrderId: string;
  decisionNote: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<WorkOrderRequestRevisionApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const noteCheck = validateRequiredText(input.decisionNote, MAX_WORK_ORDER_DECISION_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DECISION_NOTE', message: null };
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.workOrders.requestRevision({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      decisionNote: noteCheck.value,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

/**
 * On-demand @Vy pre-acceptance audit. ONLY invoked on explicit manager tap (zero auto-spend on mount).
 * Works 100% when AI is off (returns deterministic checks with source: 'deterministic').
 */
export async function auditWorkOrderSubmissionOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  projectId: string;
  workOrderId: string;
  submissionId?: string;
  locale: Locale;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<WorkOrderAuditSubmissionApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const value = await input.client.projects.workOrders.auditSubmission({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      ...(input.submissionId ? { submissionId: input.submissionId } : {}),
      locale: input.locale,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

// ============================================================================
// Cash Advances (TK 141) Mutations (R1 + idempotencyKey + Step-Up on Finance)
// ============================================================================

export async function createCashAdvanceOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  recipientName: string;
  advanceDate: string;
  dueDate?: string;
  amount: string;
  currency?: CachedFieldOpsCurrency;
  purpose: string;
  budgetLineId?: string | null;
  note?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<CashAdvanceCreateApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const recipientCheck = validateRequiredText(input.recipientName, MAX_RECIPIENT_NAME_LEN);
  if (!recipientCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_RECIPIENT', message: null };
  }
  const purposeCheck = validateRequiredText(input.purpose, MAX_ADVANCE_PURPOSE_LEN);
  if (!purposeCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_PURPOSE', message: null };
  }
  const amountCheck = validatePositiveMoneyInput(input.amount, input.currency ?? 'VND', {
    locale: input.locale,
  });
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const dateCheck = validateLocalDateYmd(input.advanceDate);
  if (!dateCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  let validDue: string | undefined;
  if (input.dueDate !== undefined && input.dueDate.trim().length > 0) {
    const dueCheck = validateLocalDateYmd(input.dueDate);
    if (!dueCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_DUE_DATE', message: null };
    }
    validDue = dueCheck.value;
  }
  const noteCheck = validateOptionalText(input.note ?? '', MAX_FIELD_OPS_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.cashAdvances.create({
      projectId: input.projectId,
      recipientName: recipientCheck.value,
      advanceDate: dateCheck.value,
      ...(validDue ? { dueDate: validDue } : {}),
      amount: amountCheck.value,
      ...(input.currency ? { currency: input.currency } : {}),
      purpose: purposeCheck.value,
      ...(input.budgetLineId !== undefined ? { budgetLineId: input.budgetLineId } : {}),
      ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

export async function settleCashAdvanceExpenseOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  currency?: CachedFieldOpsCurrency;
  category: FieldOpsExpenseCategory;
  title: string;
  vendorName?: string;
  incurredOn: string;
  amount: string;
  billable?: boolean;
  budgetLineId?: string | null;
  note?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<CashAdvanceSettleExpenseApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const titleCheck = validateRequiredText(input.title, MAX_EXPENSE_TITLE_LEN);
  if (!titleCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  }
  const vendorCheck = validateOptionalText(input.vendorName ?? '', MAX_VENDOR_NAME_LEN);
  if (!vendorCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_VENDOR', message: null };
  }
  const dateCheck = validateLocalDateYmd(input.incurredOn);
  if (!dateCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  const amountCheck = validatePositiveMoneyInput(input.amount, input.currency ?? 'VND', {
    locale: input.locale,
  });
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const noteCheck = validateOptionalText(input.note ?? '', MAX_EXPENSE_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.cashAdvances.settleExpense({
      projectId: input.projectId,
      advanceId: input.advanceId,
      category: input.category,
      title: titleCheck.value,
      ...(vendorCheck.value !== undefined ? { vendorName: vendorCheck.value } : {}),
      incurredOn: dateCheck.value,
      amount: amountCheck.value,
      billable: input.billable === true,
      ...(input.budgetLineId !== undefined ? { budgetLineId: input.budgetLineId } : {}),
      ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

export async function recordCashAdvanceReturnOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  currency?: CachedFieldOpsCurrency;
  returnedOn: string;
  amount: string;
  note?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<CashAdvanceRecordCashReturnApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const dateCheck = validateLocalDateYmd(input.returnedOn);
  if (!dateCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  const amountCheck = validatePositiveMoneyInput(input.amount, input.currency ?? 'VND', {
    locale: input.locale,
  });
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const noteCheck = validateOptionalText(input.note ?? '', MAX_FIELD_OPS_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.cashAdvances.recordCashReturn({
      projectId: input.projectId,
      advanceId: input.advanceId,
      returnedOn: dateCheck.value,
      amount: amountCheck.value,
      ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeFieldOpsError(error, input.onKernelError);
  }
}

export async function proposeFinanceCashAdvanceOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  payoutAccount?: string;
  exchangeRate?: string;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<CashAdvanceProposeFinanceAdvanceApiResult>> {
  let payoutAccount = '1111';
  if (input.payoutAccount !== undefined && input.payoutAccount.trim().length > 0) {
    const acct = validateAccountCodeInput(input.payoutAccount);
    if (!acct.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_ACCOUNT', message: null };
    }
    payoutAccount = acct.value;
  }
  let validRate: string | undefined;
  if (input.exchangeRate !== undefined && input.exchangeRate.trim().length > 0) {
    const fx = validateFieldOpsExchangeRate(input.exchangeRate, input.locale);
    if (!fx.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_EXCHANGE_RATE', message: null };
    }
    validRate = fx.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.cashAdvances.proposeFinanceAdvance({
        projectId: input.projectId,
        advanceId: input.advanceId,
        payoutAccount,
        ...(validRate ? { exchangeRate: validRate } : {}),
        idempotencyKey,
      }),
  });
}

export async function proposeFinanceCashAdvanceSettlementOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  expenseAccount?: string;
  paymentMethod?: FieldOpsPaymentMethod;
  exchangeRate?: string;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<CashAdvanceProposeFinanceSettlementApiResult>> {
  let expenseAccount = '6422';
  if (input.expenseAccount !== undefined && input.expenseAccount.trim().length > 0) {
    const acct = validateAccountCodeInput(input.expenseAccount);
    if (!acct.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_ACCOUNT', message: null };
    }
    expenseAccount = acct.value;
  }
  let validRate: string | undefined;
  if (input.exchangeRate !== undefined && input.exchangeRate.trim().length > 0) {
    const fx = validateFieldOpsExchangeRate(input.exchangeRate, input.locale);
    if (!fx.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_EXCHANGE_RATE', message: null };
    }
    validRate = fx.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.cashAdvances.proposeFinanceSettlement({
        projectId: input.projectId,
        advanceId: input.advanceId,
        expenseAccount,
        paymentMethod: input.paymentMethod ?? 'cash',
        acknowledgeNonCashVatRisk: false,
        ...(validRate ? { exchangeRate: validRate } : {}),
        idempotencyKey,
      }),
  });
}

// ============================================================================
// Materials Mutations (R2: ALWAYS guarded by StepUpGate + idempotencyKey)
// ============================================================================

export async function issueProjectMaterialOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  sourceKind: CachedMaterialSourceKind;
  issuedOn: string;
  quantity: string;
  currency?: CachedFieldOpsCurrency;
  itemCode?: string;
  itemName?: string;
  unit?: string;
  unitCost?: string;
  financeStockItemId?: string;
  financeWarehouseId?: string | null;
  exchangeRate?: string;
  budgetLineId?: string | null;
  note?: string;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<MaterialIssueApiResult>> {
  const dateCheck = validateLocalDateYmd(input.issuedOn);
  if (!dateCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  const qtyCheck = validatePositiveQuantityInput(input.quantity, input.locale);
  if (!qtyCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_QUANTITY', message: null };
  }
  const noteCheck = validateOptionalText(input.note ?? '', MAX_FIELD_OPS_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  let validRate: string | undefined;
  if (input.exchangeRate !== undefined && input.exchangeRate.trim().length > 0) {
    const fx = validateFieldOpsExchangeRate(input.exchangeRate, input.locale);
    if (!fx.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_EXCHANGE_RATE', message: null };
    }
    validRate = fx.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);

  if (input.sourceKind === 'finance_stock') {
    const stockId = input.financeStockItemId?.trim() ?? '';
    if (!stockId) {
      return { ok: false, kind: 'validation', code: 'STOCK_ITEM_REQUIRED', message: null };
    }
    const whId = input.financeWarehouseId?.trim() || null;
    return runWithStepUp({
      stepUp: input.stepUp,
      prompt: input.stepUpPrompt,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
      action: () =>
        input.client.projects.materials.issue({
          projectId: input.projectId,
          sourceKind: 'finance_stock',
          issuedOn: dateCheck.value,
          quantity: qtyCheck.value,
          financeStockItemId: stockId,
          ...(whId ? { financeWarehouseId: whId } : {}),
          ...(validRate ? { exchangeRate: validRate } : {}),
          ...(input.budgetLineId !== undefined ? { budgetLineId: input.budgetLineId } : {}),
          ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
          idempotencyKey,
        }),
    });
  }

  const nameCheck = validateRequiredText(input.itemName ?? '', MAX_MATERIAL_NAME_LEN);
  if (!nameCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_ITEM_NAME', message: null };
  }
  const unitCheck = validateRequiredText(input.unit ?? '', MAX_MATERIAL_UNIT_LEN);
  if (!unitCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_UNIT', message: null };
  }
  const costCheck = validateMaterialUnitCostInput(input.unitCost ?? '', input.locale);
  if (!costCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_UNIT_COST', message: null };
  }
  const codeCheck = validateOptionalText(input.itemCode ?? '', MAX_MATERIAL_CODE_LEN);
  if (!codeCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_ITEM_CODE', message: null };
  }

  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.materials.issue({
        projectId: input.projectId,
        sourceKind: 'manual',
        issuedOn: dateCheck.value,
        quantity: qtyCheck.value,
        ...(input.currency ? { currency: input.currency } : {}),
        ...(codeCheck.value !== undefined ? { itemCode: codeCheck.value } : {}),
        itemName: nameCheck.value,
        unit: unitCheck.value,
        unitCost: costCheck.value,
        ...(input.budgetLineId !== undefined ? { budgetLineId: input.budgetLineId } : {}),
        ...(noteCheck.value !== undefined ? { note: noteCheck.value } : {}),
        idempotencyKey,
      }),
  });
}

export async function returnProjectMaterialOnServer(input: {
  client: Pick<FieldOpsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  issueId: string;
  returnKind: MaterialReturnKind;
  returnedOn: string;
  quantity?: string;
  maxNetQuantity?: string;
  returnNote?: string;
  syncFinanceStock?: boolean;
  locale?: Locale;
  stepUpPrompt: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<FieldOpsActionOutcome<MaterialReturnApiResult>> {
  const dateCheck = validateLocalDateYmd(input.returnedOn);
  if (!dateCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_DATE', message: null };
  }
  const noteCheck = validateOptionalText(input.returnNote ?? '', MAX_FIELD_OPS_NOTE_LEN);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  let validQty: string | undefined;
  if (input.returnKind === 'partial_return') {
    const qtyCheck = validatePositiveQuantityInput(input.quantity ?? '', input.locale);
    if (!qtyCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_QUANTITY', message: null };
    }
    if (input.maxNetQuantity) {
      const cmp = compareDecimalStrings(qtyCheck.value, input.maxNetQuantity, 6);
      if (cmp === null || cmp > 0) {
        return { ok: false, kind: 'validation', code: 'QUANTITY_EXCEEDS_NET', message: null };
      }
    }
    validQty = qtyCheck.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  return runWithStepUp({
    stepUp: input.stepUp,
    prompt: input.stepUpPrompt,
    isOffline: input.isOffline,
    onKernelError: input.onKernelError,
    action: () =>
      input.client.projects.materials.returnMaterial({
        projectId: input.projectId,
        issueId: input.issueId,
        returnKind: input.returnKind,
        returnedOn: dateCheck.value,
        ...(validQty ? { quantity: validQty } : {}),
        ...(noteCheck.value !== undefined ? { returnNote: noteCheck.value } : {}),
        ...(input.syncFinanceStock !== undefined
          ? { syncFinanceStock: input.syncFinanceStock }
          : {}),
        idempotencyKey,
      }),
  });
}
