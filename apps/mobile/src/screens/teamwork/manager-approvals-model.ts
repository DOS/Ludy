// SPDX-License-Identifier: AGPL-3.0-only
// Domain model, pure BigInt decimal-string money helpers, role/scope gating, bounded multi-project
// aggregator, validation, and action wrappers for Mobile Manager Approvals Hub (issue #10833).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { StepUpGate } from '../../auth/step-up.ts';
import type { MessageKey } from '../../i18n.ts';
import { approveInboxProposal, rejectInboxProposal } from '../approvals/actions.ts';
import {
  createIdempotencyKey,
  formatMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type {
  CachedAutomationProposal,
  CachedCashAdvanceFinanceStage,
  CachedChangeOrderApprovedVia,
  CachedChangeOrderPendingStatus,
  CachedExpenseEffectiveStatus,
  CachedExpensePendingInboxProposal,
  CachedManagerApprovalCashAdvance,
  CachedManagerApprovalChangeOrder,
  CachedManagerApprovalExpense,
  CachedManagerApprovalProject,
  CachedManagerApprovalsSnapshot,
  CachedManagerApprovalWorkOrder,
  CachedSubmittedTimeEntry,
  CachedWorkOrderVatRate,
} from './manager-approvals-cache.ts';
import { canUseTeamwork, isOrgManagerRole, type TeamworkErrorKind } from './model.ts';

export const MAX_APPROVAL_PROJECTS = 8;
export const APPROVAL_PROJECTS_FETCH_LIMIT = 50;
export const APPROVAL_TIME_SUMMARY_LIMIT = 50;
export const MAX_TIMESHEET_PAGES_PER_PROJECT = 4;
export const APPROVAL_EXPENSES_LIST_LIMIT = 50;
export const MAX_EXPENSE_PAGES_PER_PROJECT = 4;
export const APPROVAL_AUTOMATIONS_LIST_LIMIT = 30;
export const APPROVAL_WORK_ORDERS_LIST_LIMIT = 50;
export const MAX_WORK_ORDER_PAGES_PER_PROJECT = 4;
export const APPROVAL_CASH_ADVANCES_LIST_LIMIT = 50;
export const MAX_CASH_ADVANCE_PAGES_PER_PROJECT = 4;
export const MAX_CASH_ADVANCE_LIVE_STATUS_BATCH = 50;
export const MAX_PENDING_VOUCHER_DETAIL_PRECHECKS = 20;
export const MAX_TIMESHEET_BATCH_SIZE = 200;
export const MAX_TIMESHEET_REJECTION_NOTE_LEN = 500;
export const MAX_AUTOMATION_DECISION_NOTE_LEN = 500;
export const MAX_CHANGE_ORDER_DECISION_NOTE_LEN = 500;
export const MAX_WORK_ORDER_DECISION_NOTE_LEN = 500;

const MONEY_SCALE_DIGITS = 4;
const MONEY_SCALE_FACTOR = 10_000n;
const RATE_SCALE_DIGITS = 6;
const RATE_SCALE_FACTOR = 1_000_000n;
const DECIMAL_INPUT_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;
const EXCHANGE_RATE_RE = /^\d{1,13}(\.\d{1,10})?$/;
const CASH_ADVANCE_EXCHANGE_RATE_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,9}(?:\.\d{1,6})?)$/;

function isDisallowedControlCode(code: number): boolean {
  return (
    code <= 0x08 ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    code === 0x7f
  );
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isDisallowedControlCode(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    out += isDisallowedControlCode(value.charCodeAt(i)) ? ' ' : value[i];
  }
  return out;
}

export type ManagerApprovalsFilter =
  | 'all'
  | 'timesheets'
  | 'expenses'
  | 'automations'
  | 'change_orders'
  | 'work_orders'
  | 'cash_advances';

export type ProjectsListResult = Awaited<ReturnType<LudyClient['projects']['list']>>;
export type ProjectTimeSummaryApiResult = Awaited<ReturnType<LudyClient['projects']['timeSummary']>>;
export type ProjectTimeBatchApproveApiResult = Awaited<
  ReturnType<LudyClient['projects']['timesheet']['batchApprove']>
>;
export type ProjectExpensesListApiResult = Awaited<ReturnType<LudyClient['projects']['expenses']['list']>>;
export type ProjectExpensesLiveFinanceStatusApiResult = Awaited<
  ReturnType<LudyClient['projects']['expenses']['liveFinanceStatus']>
>;
export type ProjectExpenseProposeVoucherApiResult = Awaited<
  ReturnType<LudyClient['projects']['expenses']['proposeFinanceVoucher']>
>;
export type ProjectExpenseResetRejectedApiResult = Awaited<
  ReturnType<LudyClient['projects']['expenses']['resetRejectedProposal']>
>;
export type ProjectAutomationProposalsListApiResult = Awaited<
  ReturnType<LudyClient['projects']['automations']['proposalsList']>
>;
export type ProjectAutomationProposalApproveApiResult = Awaited<
  ReturnType<LudyClient['projects']['automations']['proposalApprove']>
>;
export type ProjectAutomationProposalRejectApiResult = Awaited<
  ReturnType<LudyClient['projects']['automations']['proposalReject']>
>;
export type ProjectChangeOrdersListApiResult = Awaited<
  ReturnType<LudyClient['projects']['changeOrders']['list']>
>;
export type ProjectChangeOrderRecordDecisionApiResult = Awaited<
  ReturnType<LudyClient['projects']['changeOrders']['recordInternalDecision']>
>;
export type ProjectChangeOrderApplyApiResult = Awaited<
  ReturnType<LudyClient['projects']['changeOrders']['apply']>
>;
export type ProjectWorkOrdersListApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['list']>
>;
export type ProjectWorkOrderAcceptApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['accept']>
>;
export type ProjectWorkOrderRequestRevisionApiResult = Awaited<
  ReturnType<LudyClient['projects']['workOrders']['requestRevision']>
>;
export type ProjectCashAdvancesListApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['list']>
>;
export type ProjectCashAdvancesLiveFinanceStatusApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['liveFinanceStatus']>
>;
export type ProjectCashAdvanceProposeAdvanceApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['proposeFinanceAdvance']>
>;
export type ProjectCashAdvanceProposeSettlementApiResult = Awaited<
  ReturnType<LudyClient['projects']['cashAdvances']['proposeFinanceSettlement']>
>;
export type PendingInboxListApiResult = Awaited<ReturnType<LudyClient['inbox']['list']>>;

export interface ManagerApprovalsClient {
  projects: {
    list: LudyClient['projects']['list'];
    timeSummary: LudyClient['projects']['timeSummary'];
    timesheet: {
      batchApprove: LudyClient['projects']['timesheet']['batchApprove'];
    };
    expenses: {
      list: LudyClient['projects']['expenses']['list'];
      liveFinanceStatus: LudyClient['projects']['expenses']['liveFinanceStatus'];
      proposeFinanceVoucher: LudyClient['projects']['expenses']['proposeFinanceVoucher'];
      resetRejectedProposal: LudyClient['projects']['expenses']['resetRejectedProposal'];
    };
    automations: {
      proposalsList: LudyClient['projects']['automations']['proposalsList'];
      proposalApprove: LudyClient['projects']['automations']['proposalApprove'];
      proposalReject: LudyClient['projects']['automations']['proposalReject'];
    };
    changeOrders?: {
      list: LudyClient['projects']['changeOrders']['list'];
      recordInternalDecision: LudyClient['projects']['changeOrders']['recordInternalDecision'];
      apply: LudyClient['projects']['changeOrders']['apply'];
    };
    workOrders?: {
      list: LudyClient['projects']['workOrders']['list'];
      accept: LudyClient['projects']['workOrders']['accept'];
      requestRevision: LudyClient['projects']['workOrders']['requestRevision'];
    };
    cashAdvances?: {
      list: LudyClient['projects']['cashAdvances']['list'];
      liveFinanceStatus: LudyClient['projects']['cashAdvances']['liveFinanceStatus'];
      proposeFinanceAdvance: LudyClient['projects']['cashAdvances']['proposeFinanceAdvance'];
      proposeFinanceSettlement: LudyClient['projects']['cashAdvances']['proposeFinanceSettlement'];
    };
  };
  inbox: {
    list: LudyClient['inbox']['list'];
    get?: LudyClient['inbox']['get'];
  };
  org?: {
    get: LudyClient['org']['get'];
  };
}

export type ManagerApprovalActionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export type StepUpManagerApprovalActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | 'biometric'
        | 'kernel-step-up'
        | 'server-mfa-cancelled'
        | 'server-mfa-account-mismatch'
        | 'server-mfa-failed';
      code: string | null;
      message: string | null;
    }
  | {
      ok: false;
      reason: 'error';
      kind: TeamworkErrorKind;
      code: string | null;
      message: string | null;
    };

export type ManagerApprovalsLoadOutcome =
  | { ok: true; value: CachedManagerApprovalsSnapshot; partial: boolean }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export interface ManageableProjectCandidate {
  id: string;
  name: string;
  status: string;
  canManage: boolean;
}

export interface CurrencyMoneyTotal {
  currency: string;
  total: string;
}

export interface TimesheetApprovalGroup {
  groupKey: string;
  projectId: string;
  projectName: string;
  userId: string | null;
  userDisplayName: string | null;
  currency: string;
  totalMinutes: number;
  billableMinutes: number;
  billableTotal: string;
  entryIds: string[];
  approvableEntryIds: string[];
  entries: CachedSubmittedTimeEntry[];
}

export interface ManagerApprovalActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
}

export function createManagerApprovalActionLock(): ManagerApprovalActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      if (active.has(key)) return false;
      active.add(key);
      return true;
    },
    release(key: string): void {
      active.delete(key);
    },
  };
}

// Pure integer-scaled BigInt parser (scale 10^4, up to 4 decimals; half-up rounding if > 4 decimals).
// Never converts decimal money strings through JS floating-point `number`.
function parseDecimalToScaledBigInt(raw: string): bigint | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = DECIMAL_INPUT_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';

  let scaledFrac = 0n;
  if (fracPart.length === 0) {
    scaledFrac = 0n;
  } else if (fracPart.length <= MONEY_SCALE_DIGITS) {
    scaledFrac = BigInt(fracPart.padEnd(MONEY_SCALE_DIGITS, '0'));
  } else {
    const head = fracPart.slice(0, MONEY_SCALE_DIGITS);
    const nextDigit = fracPart.charCodeAt(MONEY_SCALE_DIGITS) - 48;
    scaledFrac = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
  }

  const magnitude = BigInt(intPart) * MONEY_SCALE_FACTOR + scaledFrac;
  return sign * magnitude;
}

function formatScaledBigIntToDecimal(scaled: bigint): string {
  if (scaled === 0n) return '0';
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const intPart = abs / MONEY_SCALE_FACTOR;
  const fracPart = abs % MONEY_SCALE_FACTOR;
  const sign = negative ? '-' : '';
  if (fracPart === 0n) {
    return `${sign}${intPart.toString()}`;
  }
  const fracText = fracPart.toString().padStart(MONEY_SCALE_DIGITS, '0').replace(/0+$/, '');
  return `${sign}${intPart.toString()}.${fracText}`;
}

export function sumDecimalMoneyStrings(values: readonly string[]): string {
  let total = 0n;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const parsed = parseDecimalToScaledBigInt(raw);
    if (parsed !== null) {
      total += parsed;
    }
  }
  return formatScaledBigIntToDecimal(total);
}

export function sumMoneyByCurrency(
  items: readonly { amount: string | null | undefined; currency: string | null | undefined }[],
): CurrencyMoneyTotal[] {
  const buckets = new Map<string, string[]>();
  for (const item of items) {
    if (!item.amount || !item.amount.trim()) continue;
    const currency = (item.currency ?? 'VND').trim().toUpperCase() || 'VND';
    const list = buckets.get(currency);
    if (list) {
      list.push(item.amount);
    } else {
      buckets.set(currency, [item.amount]);
    }
  }
  const result: CurrencyMoneyTotal[] = [];
  for (const [currency, amounts] of buckets.entries()) {
    const total = sumDecimalMoneyStrings(amounts);
    if (total !== '0') {
      result.push({ currency, total });
    }
  }
  result.sort((a, b) => {
    if (a.currency === 'VND' && b.currency !== 'VND') return -1;
    if (b.currency === 'VND' && a.currency !== 'VND') return 1;
    return a.currency.localeCompare(b.currency);
  });
  return result;
}

export function formatSignedDecimalMoney(
  raw: string | null | undefined,
  currency: string,
  locale: Locale,
): string {
  if (!raw || !raw.trim()) return formatMoney('0', currency, locale);
  const parsed = parseDecimalToScaledBigInt(raw);
  if (parsed === null || parsed === 0n) {
    return formatMoney('0', currency, locale);
  }
  const normalized = formatScaledBigIntToDecimal(parsed);
  const formatted = formatMoney(normalized, currency, locale);
  return parsed > 0n ? `+${formatted}` : formatted;
}

export function formatSignedHoursDelta(minutes: number): string {
  const safe = Number.isFinite(minutes) ? Math.trunc(minutes) : 0;
  if (safe === 0) return '0m';
  const sign = safe > 0 ? '+' : '-';
  const abs = Math.abs(safe);
  const hours = Math.floor(abs / 60);
  const rem = abs % 60;
  if (hours === 0) return `${sign}${rem}m`;
  if (rem === 0) return `${sign}${hours}h`;
  return `${sign}${hours}h ${rem}m`;
}

export function formatSignedDaysDelta(days: number): string {
  const safe = Number.isFinite(days) ? Math.trunc(days) : 0;
  if (safe === 0) return '0';
  return safe > 0 ? `+${safe}` : String(safe);
}

export function summarizeChangeOrdersByCurrency(
  items: readonly CachedManagerApprovalChangeOrder[],
): CurrencyMoneyTotal[] {
  return sumMoneyByCurrency(
    items
      .filter((item) => item.amountDelta !== null)
      .map((item) => ({ amount: item.amountDelta, currency: item.currency })),
  );
}

export function summarizeWorkOrdersByCurrency(
  items: readonly CachedManagerApprovalWorkOrder[],
): CurrencyMoneyTotal[] {
  return sumMoneyByCurrency(
    items.map((item) => ({
      amount: item.latestClaimedAmount ?? item.agreedAmount,
      currency: item.currency,
    })),
  );
}

export function summarizeCashAdvancesByCurrency(
  items: readonly CachedManagerApprovalCashAdvance[],
): CurrencyMoneyTotal[] {
  return sumMoneyByCurrency(
    items.map((item) => ({
      amount: item.amount,
      currency: item.currency,
    })),
  );
}

export function isManagerApprovalStepUpError(error: unknown): boolean {
  return isMfaRequired(error) || isStepUpRequired(error);
}

// Writes are permitted only after a successful live server load in the active scope.
// Hydrated cached snapshots remain strictly read-only while the initial load is pending
// or after an offline/generic refresh failure.
export function isManagerApprovalsReadOnly(input: {
  isReadOnly: boolean;
  liveOutcome: ManagerApprovalsLoadOutcome | undefined;
}): boolean {
  if (input.isReadOnly) return true;
  return input.liveOutcome?.ok !== true;
}

export function decimalMoneyAmountsDiffer(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  if (!a || !b) return false;
  const parsedA = parseDecimalToScaledBigInt(a);
  const parsedB = parseDecimalToScaledBigInt(b);
  if (parsedA === null || parsedB === null) {
    return a.trim() !== b.trim();
  }
  return parsedA !== parsedB;
}

function roundNonNegativeScaledHalfUp(scaled: bigint, decimals: 0 | 2): bigint {
  if (scaled <= 0n) return 0n;
  const step = decimals === 0 ? MONEY_SCALE_FACTOR : 100n;
  const half = step / 2n;
  return ((scaled + half) / step) * step;
}

export function computeWorkOrderGrossPreview(
  netAmount: string,
  vatRate: CachedWorkOrderVatRate,
  currency = 'VND',
): { net: string; vat: string; gross: string } {
  const normalizedCurrency = currency.trim().toUpperCase();
  const rawNetScaled = parseDecimalToScaledBigInt(netAmount) ?? 0n;
  const netScaled =
    normalizedCurrency === 'VND' ? roundNonNegativeScaledHalfUp(rawNetScaled, 0) : rawNetScaled;
  const rateNum =
    vatRate === '5%' ? 5n : vatRate === '8%' ? 8n : vatRate === '10%' ? 10n : 0n;

  let vatScaled = 0n;
  if (rateNum !== 0n && netScaled > 0n) {
    if (normalizedCurrency === 'VND') {
      const netWhole = netScaled / MONEY_SCALE_FACTOR;
      const vatWhole = (netWhole * rateNum + 50n) / 100n;
      vatScaled = vatWhole * MONEY_SCALE_FACTOR;
    } else {
      // netScaled is scaled by 10^4; netScaled * rateNum is scaled by 10^6; round half-up to 2 decimals.
      const vatCents = (netScaled * rateNum + 5_000n) / 10_000n;
      vatScaled = vatCents * 100n;
    }
  }
  const grossScaled = netScaled + vatScaled;
  return {
    net: formatScaledBigIntToDecimal(netScaled),
    vat: formatScaledBigIntToDecimal(vatScaled),
    gross: formatScaledBigIntToDecimal(grossScaled),
  };
}

export function resolveCashAdvanceBookCurrency(
  advance: Pick<CachedManagerApprovalCashAdvance, 'financeAdvanceCurrency'>,
  orgBaseCurrency: string | null | undefined,
): string | null {
  const fromAdvance = advance.financeAdvanceCurrency?.trim().toUpperCase();
  if (fromAdvance) return fromAdvance;
  const fromOrg = orgBaseCurrency?.trim().toUpperCase();
  if (fromOrg) return fromOrg;
  return null;
}

function parseRateToScaledBigInt(raw: string): bigint | null {
  const match = DECIMAL_INPUT_RE.exec(raw.trim());
  if (!match || match[1] === '-') return null;
  const intPart = match[2] ?? '0';
  const fracPart = match[3] ?? '';
  let scaledFrac = 0n;
  if (fracPart.length === 0) {
    scaledFrac = 0n;
  } else if (fracPart.length <= RATE_SCALE_DIGITS) {
    scaledFrac = BigInt(fracPart.padEnd(RATE_SCALE_DIGITS, '0'));
  } else {
    const head = fracPart.slice(0, RATE_SCALE_DIGITS);
    const nextDigit = fracPart.charCodeAt(RATE_SCALE_DIGITS) - 48;
    scaledFrac = BigInt(head) + (nextDigit >= 5 ? 1n : 0n);
  }
  return BigInt(intPart) * RATE_SCALE_FACTOR + scaledFrac;
}

const BOOK_CURRENCY_MINOR_UNITS: Readonly<Record<string, 0 | 2 | 3 | 4>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  CLP: 0,
  PYG: 0,
  UGX: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BIF: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  KMF: 0,
  RWF: 0,
  KWD: 3,
  BHD: 3,
  JOD: 3,
  OMR: 3,
  TND: 3,
  IQD: 3,
  LYD: 3,
  CLF: 4,
};

export function computeConvertedBookAmount(
  amount: string,
  exchangeRate: string,
  bookCurrency: string,
): string | null {
  const amountScaled = parseDecimalToScaledBigInt(amount);
  const rateScaled = parseRateToScaledBigInt(exchangeRate);
  if (amountScaled === null || amountScaled <= 0n || rateScaled === null || rateScaled <= 0n) {
    return null;
  }
  const prod = amountScaled * rateScaled;
  const normalizedCurrency = bookCurrency.trim().toUpperCase();
  const minorUnits = BOOK_CURRENCY_MINOR_UNITS[normalizedCurrency] ?? 2;
  const scaleFactor = 10n ** BigInt(minorUnits);
  const step = (MONEY_SCALE_FACTOR * RATE_SCALE_FACTOR) / scaleFactor;
  const roundedUnits = (prod + step / 2n) / step;
  if (minorUnits === 0) {
    return roundedUnits.toString();
  }
  const intPart = roundedUnits / scaleFactor;
  const fracPart = roundedUnits % scaleFactor;
  if (fracPart === 0n) return intPart.toString();
  const fracText = fracPart.toString().padStart(minorUnits, '0').replace(/0+$/, '');
  return `${intPart.toString()}.${fracText}`;
}

export function cashAdvanceHasOverspend(
  advance: Pick<
    CachedManagerApprovalCashAdvance,
    'amount' | 'settledExpenseAmount' | 'overspendReimbursedAmount'
  >,
): boolean {
  const overspend = parseDecimalToScaledBigInt(advance.overspendReimbursedAmount) ?? 0n;
  if (overspend > 0n) return true;
  const amount = parseDecimalToScaledBigInt(advance.amount) ?? 0n;
  const settled = parseDecimalToScaledBigInt(advance.settledExpenseAmount) ?? 0n;
  return settled > amount;
}

export function formatMinutesAsHoursText(minutes: number): string {
  const safe = Number.isFinite(minutes) && minutes > 0 ? Math.trunc(minutes) : 0;
  const hours = Math.floor(safe / 60);
  const rem = safe % 60;
  if (hours === 0) return `${rem}m`;
  if (rem === 0) return `${hours}h`;
  return `${hours}h ${rem}m`;
}

export function isActiveManageableProject(project: {
  canManage?: boolean;
  status?: string;
}): boolean {
  if (project.canManage !== true) return false;
  if (!project.status) return true;
  return project.status === 'active' || project.status === 'on_hold';
}

export function canAccessManagerApprovals(input: {
  role: string | null | undefined;
  projects?: readonly { canManage?: boolean; status?: string }[] | null;
}): boolean {
  if (!canUseTeamwork(input.role)) return false;
  if (isOrgManagerRole(input.role)) return true;
  if (!Array.isArray(input.projects)) return false;
  return input.projects.some(isActiveManageableProject);
}

// Mirrors projectTimeBatchApprove separation-of-duties rule:
// org owner/admin may approve any entry; non-admin project owners cannot self-approve their own entries.
export function canApproveSubmittedTimeEntry(
  role: string | null | undefined,
  currentUserId: string | null | undefined,
  entryUserId: string | null | undefined,
): boolean {
  if (isOrgManagerRole(role)) return true;
  if (!currentUserId || !entryUserId) return false;
  return currentUserId.trim().toLowerCase() !== entryUserId.trim().toLowerCase();
}

// Mirrors projects.timesheet.batchApprove handoff-lock guard (409 TIME_ENTRY_HANDOFF_LOCKED):
// entries already billed or handed off to Finance/HR cannot be approved or rejected to draft.
export function isTimeEntryHandoffLocked(entry: {
  billedAt?: string | null;
  financeDraftId?: string | null;
  hrContractorPayoutId?: string | null;
}): boolean {
  return (
    (entry.billedAt !== undefined && entry.billedAt !== null) ||
    (entry.financeDraftId !== undefined && entry.financeDraftId !== null) ||
    (entry.hrContractorPayoutId !== undefined && entry.hrContractorPayoutId !== null)
  );
}

export function selectManageableApprovalProjects<T extends ManageableProjectCandidate>(
  projects: readonly T[],
  maxProjects = MAX_APPROVAL_PROJECTS,
): { selected: T[]; totalManageable: number; truncated: boolean } {
  const manageable = projects.filter(isActiveManageableProject);
  return {
    selected: manageable.slice(0, maxProjects),
    totalManageable: manageable.length,
    truncated: manageable.length > maxProjects,
  };
}

export function normalizeManagerApprovalsError(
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
  if (
    status === 403 ||
    code === 'FORBIDDEN' ||
    code === 'ROLE_FORBIDDEN' ||
    code === 'NOT_ELIGIBLE'
  ) {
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
    code === 'PROPOSAL_DECIDED' ||
    code === 'PROPOSAL_ALREADY_DECIDED' ||
    code === 'PROPOSAL_EXPIRED' ||
    code === 'PROJECT_AUTOMATION_PROPOSAL_STALE' ||
    code === 'PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED' ||
    code === 'PROJECT_AUTOMATION_PROPOSAL_EXPIRED' ||
    code === 'TIME_ENTRY_HANDOFF_LOCKED' ||
    code === 'TIME_ENTRY_INVALID_APPROVAL_STATE' ||
    code === 'CHANGE_ORDER_ALREADY_APPLIED' ||
    code === 'CHANGE_ORDER_ALREADY_CANCELLED' ||
    code === 'CHANGE_ORDER_ALREADY_DECIDED' ||
    code === 'CHANGE_ORDER_NOT_APPROVED' ||
    code === 'CHANGE_ORDER_ESIGN_LOCKED' ||
    code === 'PROJECT_WORK_ORDER_NOT_SUBMITTED' ||
    code === 'PROJECT_WORK_ORDER_ALREADY_ACCEPTED' ||
    code === 'PROJECT_WORK_ORDER_LOCKED' ||
    code === 'PROJECT_CASH_ADVANCE_ALREADY_BRIDGED' ||
    code === 'PROJECT_CASH_ADVANCE_LOCKED' ||
    code === 'PROJECT_CASH_ADVANCE_NOT_OPEN' ||
    code === 'PROJECT_CASH_ADVANCE_PROPOSAL_ACTIVE' ||
    code === 'PROJECT_CASH_ADVANCE_NO_UNBRIDGED_SETTLEMENTS' ||
    code === 'PROJECT_CASH_ADVANCE_OVERSPEND_REQUIRES_ALL_RECEIPTS' ||
    code === 'ADVANCE_NOT_OPEN'
  ) {
    return { ok: false, kind: 'conflict', code, message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message };
  }
  return { ok: false, kind: 'generic', code, message };
}

export function validateTimesheetRejectionNote(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'empty' | 'too_long' | 'control_chars'; max?: number } {
  if (hasControlChars(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (trimmed.length > MAX_TIMESHEET_REJECTION_NOTE_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_TIMESHEET_REJECTION_NOTE_LEN };
  }
  return { ok: true, value: trimmed };
}

export function validateAutomationDecisionNote(
  raw: string,
): { ok: true; value: string | undefined } | { ok: false; reason: 'too_long' | 'control_chars'; max?: number } {
  if (hasControlChars(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_AUTOMATION_DECISION_NOTE_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_AUTOMATION_DECISION_NOTE_LEN };
  }
  return { ok: true, value: trimmed };
}

// Mirrors web `apps/app/src/lib/exchange-rate.ts` (`parseExchangeRate`) for VND books:
// Vietnamese writes 25.450 or 25,450 for 25450 (groups of exactly 3 digits after one separator type are thousands).
// For non-VND books (e.g. EUR -> USD 1.085 or 1,085), a lone separator is treated as a decimal point so rates
// around 1.xxx are never inflated 1000x; multi-group separators (1,234,567) or mixed separators (1.234,5) still group thousands.
function parseLocalizedExchangeRate(raw: string, bookCurrency = 'VND'): string | null {
  const value = raw.replace(/\s/g, '');
  if (!value || /^0\d/.test(value)) return null;
  const isVndBook = bookCurrency.trim().toUpperCase() === 'VND';
  let plain: string;
  if (
    isVndBook &&
    /^[1-9]\d{0,2}([.,]\d{3})+$/.test(value) &&
    new Set(value.replace(/\d/g, '')).size === 1
  ) {
    plain = value.replace(/[.,]/g, '');
  } else if (
    !isVndBook &&
    /^[1-9]\d{0,2}([.,]\d{3}){2,}$/.test(value) &&
    new Set(value.replace(/\d/g, '')).size === 1
  ) {
    plain = value.replace(/[.,]/g, '');
  } else if (/^[1-9]\d{0,2}(\.\d{3})+,\d{1,10}$/.test(value)) {
    plain = value.replace(/\./g, '').replace(',', '.');
  } else if (/^[1-9]\d{0,2}(,\d{3})+\.\d{1,10}$/.test(value)) {
    plain = value.replace(/,/g, '');
  } else if (/^\d+([.,]\d{1,10})?$/.test(value)) {
    plain = value.replace(',', '.');
  } else {
    return null;
  }
  const [whole = '', fraction = ''] = plain.split('.');
  const trimmedWhole = whole.replace(/^0+(?=\d)/, '');
  const trimmedFraction = fraction.replace(/0+$/, '');
  if (trimmedWhole.length > 13 || !/[1-9]/.test(trimmedWhole + trimmedFraction)) return null;
  return trimmedFraction ? `${trimmedWhole}.${trimmedFraction}` : trimmedWhole;
}

export function validateExchangeRateInput(
  raw: string,
  bookCurrency = 'VND',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const parsed = parseLocalizedExchangeRate(raw, bookCurrency);
  if (!parsed || !EXCHANGE_RATE_RE.test(parsed)) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: parsed };
}

export function validateCashAdvanceExchangeRateInput(
  raw: string,
  bookCurrency = 'VND',
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const parsed = parseLocalizedExchangeRate(raw, bookCurrency);
  if (!parsed || !CASH_ADVANCE_EXCHANGE_RATE_RE.test(parsed)) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: parsed };
}

export function validateChangeOrderDecisionNote(
  raw: string,
): { ok: true; value: string | undefined } | { ok: false; reason: 'too_long' | 'control_chars'; max?: number } {
  if (hasControlChars(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_CHANGE_ORDER_DECISION_NOTE_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_CHANGE_ORDER_DECISION_NOTE_LEN };
  }
  return { ok: true, value: trimmed };
}

export function validateWorkOrderRevisionNote(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'empty' | 'too_long' | 'control_chars'; max?: number } {
  if (hasControlChars(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (trimmed.length > MAX_WORK_ORDER_DECISION_NOTE_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_WORK_ORDER_DECISION_NOTE_LEN };
  }
  return { ok: true, value: trimmed };
}

export function validateWorkOrderAcceptNote(
  raw: string,
): { ok: true; value: string | undefined } | { ok: false; reason: 'too_long' | 'control_chars'; max?: number } {
  if (hasControlChars(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_WORK_ORDER_DECISION_NOTE_LEN) {
    return { ok: false, reason: 'too_long', max: MAX_WORK_ORDER_DECISION_NOTE_LEN };
  }
  return { ok: true, value: trimmed };
}

const HIGH_IMPACT_AUTOMATION_ACTION_TYPES: ReadonlySet<string> = new Set([
  'send_portal_reply',
  'draft_portal_reply',
  'bulk_edit',
  'create_milestone_invoice_draft',
  'change_committed_due_date',
]);

const FULL_REVIEW_AUTOMATION_ACTION_TYPES: ReadonlySet<string> = new Set([
  'send_portal_reply',
  'draft_portal_reply',
  'bulk_edit',
  'summarize_thread',
]);

export function automationProposalRequiresConfirmation(actionType: string): boolean {
  return HIGH_IMPACT_AUTOMATION_ACTION_TYPES.has(actionType);
}

export function automationProposalRequiresFullReview(actionType: string): boolean {
  return FULL_REVIEW_AUTOMATION_ACTION_TYPES.has(actionType);
}

export function automationActionLabelKey(actionType: string): MessageKey {
  switch (actionType) {
    case 'send_portal_reply':
      return 'teamwork.managerApprovals.autoAction.sendPortalReply';
    case 'draft_portal_reply':
      return 'teamwork.managerApprovals.autoAction.draftPortalReply';
    case 'bulk_edit':
      return 'teamwork.managerApprovals.autoAction.bulkEdit';
    case 'change_committed_due_date':
      return 'teamwork.managerApprovals.autoAction.changeCommittedDueDate';
    case 'triage_suggest':
      return 'teamwork.managerApprovals.autoAction.triageSuggest';
    case 'summarize_thread':
      return 'teamwork.managerApprovals.autoAction.summarizeThread';
    case 'draft_subtasks':
      return 'teamwork.managerApprovals.autoAction.draftSubtasks';
    case 'draft_release_notes':
      return 'teamwork.managerApprovals.autoAction.draftReleaseNotes';
    case 'create_milestone_invoice_draft':
      return 'teamwork.managerApprovals.autoAction.createMilestoneInvoiceDraft';
    default:
      return 'teamwork.managerApprovals.autoAction.other';
  }
}

export function expenseCategoryLabelKey(category: string): MessageKey {
  switch (category) {
    case 'contractor':
      return 'teamwork.managerApprovals.expenseCat.contractor';
    case 'software':
      return 'teamwork.managerApprovals.expenseCat.software';
    case 'travel':
      return 'teamwork.managerApprovals.expenseCat.travel';
    case 'ads':
      return 'teamwork.managerApprovals.expenseCat.ads';
    case 'equipment':
      return 'teamwork.managerApprovals.expenseCat.equipment';
    default:
      return 'teamwork.managerApprovals.expenseCat.other';
  }
}

export function expenseLiveStatusLabelKey(status: CachedExpenseEffectiveStatus): MessageKey {
  switch (status) {
    case 'none':
      return 'teamwork.managerApprovals.expenseStatus.none';
    case 'pending':
      return 'teamwork.managerApprovals.expenseStatus.pending';
    case 'approved':
      return 'teamwork.managerApprovals.expenseStatus.approved';
    case 'posted':
      return 'teamwork.managerApprovals.expenseStatus.posted';
    case 'rejected':
      return 'teamwork.managerApprovals.expenseStatus.rejected';
    case 'expired':
      return 'teamwork.managerApprovals.expenseStatus.expired';
    case 'failed':
      return 'teamwork.managerApprovals.expenseStatus.failed';
    default:
      return 'teamwork.managerApprovals.expenseStatus.unknown';
  }
}

export function changeOrderStatusLabelKey(status: CachedChangeOrderPendingStatus): MessageKey {
  switch (status) {
    case 'approved':
      return 'teamwork.managerApprovals.changeOrder.status.approved';
    case 'sent':
      return 'teamwork.managerApprovals.changeOrder.status.sent';
    default:
      return 'teamwork.managerApprovals.changeOrder.status.draft';
  }
}

export function changeOrderApprovedViaLabelKey(
  approvedVia: CachedChangeOrderApprovedVia,
): MessageKey {
  switch (approvedVia) {
    case 'portal':
      return 'teamwork.managerApprovals.changeOrder.approvedVia.portal';
    case 'esign':
      return 'teamwork.managerApprovals.changeOrder.approvedVia.esign';
    default:
      return 'teamwork.managerApprovals.changeOrder.approvedVia.internal';
  }
}

export function cashAdvanceStageLabelKey(stage: CachedCashAdvanceFinanceStage): MessageKey {
  switch (stage) {
    case 'advance_pending':
      return 'teamwork.managerApprovals.cashAdvance.stage.advancePending';
    case 'advance_rejected':
      return 'teamwork.managerApprovals.cashAdvance.stage.advanceRejected';
    case 'settlement_ready':
      return 'teamwork.managerApprovals.cashAdvance.stage.settlementReady';
    case 'settlement_pending':
      return 'teamwork.managerApprovals.cashAdvance.stage.settlementPending';
    case 'settlement_rejected':
      return 'teamwork.managerApprovals.cashAdvance.stage.settlementRejected';
    default:
      return 'teamwork.managerApprovals.cashAdvance.stage.unbridged';
  }
}

function cleanPlainText(value: unknown, maxLen = 240): string | null {
  if (typeof value !== 'string') return null;
  const normalized = stripControlChars(value).replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 3)}...`;
}

function formatStringList(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const items = raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => stripControlChars(v).trim());
  if (items.length === 0) return null;
  return `(${items.length}) ${items.join(', ')}`;
}

function formatScalarField(value: unknown): string | null {
  if (value === null) return '(clear)';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') {
    const cleaned = stripControlChars(value).trim();
    return cleaned.length > 0 ? cleaned : null;
  }
  return null;
}

export function extractAutomationFullText(
  actionType: string,
  payload: Record<string, unknown> | null | undefined,
): string | null {
  if (!payload || typeof payload !== 'object') return null;

  if (actionType === 'bulk_edit') {
    const lines: string[] = [];
    const taskIds = formatStringList(payload.taskIds);
    if (taskIds) lines.push(`taskIds ${taskIds}`);
    const scalarFields = [
      'columnId',
      'priority',
      'issueType',
      'milestoneId',
      'cycleId',
      'assigneePositionId',
    ] as const;
    for (const key of scalarFields) {
      if (!(key in payload) || payload[key] === undefined) continue;
      const val = formatScalarField(payload[key]);
      if (val !== null) lines.push(`${key}: ${val}`);
    }
    const addLabels = formatStringList(payload.addLabelIds);
    if (addLabels) lines.push(`addLabelIds ${addLabels}`);
    const removeLabels = formatStringList(payload.removeLabelIds);
    if (removeLabels) lines.push(`removeLabelIds ${removeLabels}`);
    return lines.length > 0 ? lines.join('\n') : null;
  }

  if (actionType === 'draft_subtasks') {
    const list = formatStringList(payload.subtaskTitles ?? payload.subtasks);
    if (list) return `subtaskTitles ${list}`;
  }

  if (actionType === 'triage_suggest') {
    const lines: string[] = [];
    for (const key of ['triageItemId', 'taskId', 'priority', 'issueType'] as const) {
      if (!(key in payload) || payload[key] === undefined) continue;
      const val = formatScalarField(payload[key]);
      if (val !== null) lines.push(`${key}: ${val}`);
    }
    const labels = formatStringList(payload.labelIds);
    if (labels) lines.push(`labelIds ${labels}`);
    if (lines.length > 0) return lines.join('\n');
  }

  if (actionType === 'create_milestone_invoice_draft') {
    const lines: string[] = [];
    for (const key of [
      'milestoneId',
      'vatRate',
      'createPaymentIntent',
      'clientPartyId',
      'acceptanceCertificateCode',
      'invoiceRef',
    ] as const) {
      if (!(key in payload) || payload[key] === undefined) continue;
      const val = formatScalarField(payload[key]);
      if (val !== null) lines.push(`${key}: ${val}`);
    }
    if (lines.length > 0) return lines.join('\n');
  }

  if (actionType === 'change_committed_due_date') {
    const lines: string[] = [];
    for (const key of ['taskId', 'startOn', 'due'] as const) {
      if (!(key in payload) || payload[key] === undefined) continue;
      const val = formatScalarField(payload[key]);
      if (val !== null) lines.push(`${key}: ${val}`);
    }
    if (lines.length > 0) return lines.join('\n');
  }

  if (actionType === 'send_portal_reply') {
    const rawReply = typeof payload.replyBody === 'string' ? stripControlChars(payload.replyBody).trim() : '';
    return rawReply.length > 0 ? rawReply : null;
  }

  if (actionType === 'draft_portal_reply') {
    // Mirror backend branch order in modules/projects/src/automations.ts:
    // feedbackId + replyBody executes projects.portal.feedback.reply first, before portalLinkId + title + bodyMd.
    const feedbackId = typeof payload.feedbackId === 'string' ? payload.feedbackId.trim() : '';
    const rawReply = typeof payload.replyBody === 'string' ? stripControlChars(payload.replyBody).trim() : '';
    if (feedbackId.length > 0 && rawReply.length > 0) {
      return rawReply;
    }
    const portalLinkId = typeof payload.portalLinkId === 'string' ? payload.portalLinkId.trim() : '';
    const rawTitle = typeof payload.title === 'string' ? stripControlChars(payload.title).trim() : '';
    const rawBodyMd = typeof payload.bodyMd === 'string' ? stripControlChars(payload.bodyMd).trim() : '';
    if (portalLinkId.length > 0 && rawTitle.length > 0 && rawBodyMd.length > 0) {
      return `${rawTitle}\n\n${rawBodyMd}`;
    }
    return null;
  }

  if (actionType === 'summarize_thread') {
    const rawSummary =
      typeof payload.summaryText === 'string' ? stripControlChars(payload.summaryText).trim() : '';
    return rawSummary.length > 0 ? rawSummary : null;
  }

  const rawTitle = typeof payload.title === 'string' ? stripControlChars(payload.title).trim() : '';
  const rawBodyMd = typeof payload.bodyMd === 'string' ? stripControlChars(payload.bodyMd).trim() : '';
  if (rawTitle.length > 0 && rawBodyMd.length > 0) {
    return `${rawTitle}\n\n${rawBodyMd}`;
  }

  const fullTextFields = [
    'replyBody',
    'bodyMd',
    'summaryText',
    'body',
    'message',
    'releaseNotes',
    'description',
  ];
  for (const key of fullTextFields) {
    const raw = payload[key];
    if (typeof raw !== 'string') continue;
    const cleaned = stripControlChars(raw).trim();
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return null;
}

export function summarizeAutomationPayload(
  actionType: string,
  payload: Record<string, unknown> | null | undefined,
): string {
  if (!payload || typeof payload !== 'object') return '';
  const parts: string[] = [];

  const textFields = [
    'replyBody',
    'bodyMd',
    'summaryText',
    'body',
    'message',
    'summary',
    'releaseNotes',
    'description',
    'milestoneTitle',
    'title',
  ];
  for (const key of textFields) {
    const val = cleanPlainText(payload[key], 180);
    if (val) {
      parts.push(val);
      break;
    }
  }

  if (Array.isArray(payload.taskIds) && payload.taskIds.length > 0) {
    parts.push(`${payload.taskIds.length} tasks`);
    if (actionType === 'bulk_edit') {
      const changedFields = [
        'columnId',
        'priority',
        'issueType',
        'milestoneId',
        'cycleId',
        'assigneePositionId',
        'addLabelIds',
        'removeLabelIds',
      ].filter((key) => key in payload && payload[key] !== undefined);
      if (changedFields.length > 0) {
        parts.push(changedFields.join(', '));
      }
    }
  }
  const subtaskList = Array.isArray(payload.subtaskTitles)
    ? payload.subtaskTitles
    : Array.isArray(payload.subtasks)
      ? payload.subtasks
      : null;
  if (subtaskList && subtaskList.length > 0) {
    parts.push(`${subtaskList.length} subtasks`);
  }
  const newDue = cleanPlainText(payload.newDueDate ?? payload.dueDate ?? payload.due, 40);
  if (newDue) {
    parts.push(`Due: ${newDue}`);
  }
  const amount = cleanPlainText(payload.amount ?? payload.totalAmount, 40);
  const currency = cleanPlainText(payload.currency, 10);
  if (amount) {
    parts.push(currency ? `${amount} ${currency}` : amount);
  }
  if (parts.length === 0) {
    const keys = Object.keys(payload).filter((k) => payload[k] !== null && payload[k] !== undefined);
    if (keys.length > 0) {
      parts.push(`${actionType}: ${keys.slice(0, 4).join(', ')}`);
    }
  }
  return cleanPlainText(parts.join(' | '), 280) ?? '';
}

export function groupSubmittedTimesheets(
  entries: readonly CachedSubmittedTimeEntry[],
): TimesheetApprovalGroup[] {
  const byKey = new Map<string, TimesheetApprovalGroup>();
  for (const entry of entries) {
    const memberKey = entry.userId ?? '__unknown__';
    const groupKey = `${entry.projectId}::${memberKey}`;
    const existing = byKey.get(groupKey);
    if (existing) {
      existing.entries.push(entry);
      existing.entryIds.push(entry.id);
      if (entry.canApprove) {
        existing.approvableEntryIds.push(entry.id);
      }
      existing.totalMinutes += entry.durationMinutes;
      if (entry.billable) {
        existing.billableMinutes += entry.durationMinutes;
      }
    } else {
      byKey.set(groupKey, {
        groupKey,
        projectId: entry.projectId,
        projectName: entry.projectName,
        userId: entry.userId,
        userDisplayName: entry.userDisplayName,
        currency: entry.currency,
        totalMinutes: entry.durationMinutes,
        billableMinutes: entry.billable ? entry.durationMinutes : 0,
        billableTotal: '0',
        entryIds: [entry.id],
        approvableEntryIds: entry.canApprove ? [entry.id] : [],
        entries: [entry],
      });
    }
  }
  const groups = Array.from(byKey.values()).map((group) => ({
    ...group,
    billableTotal: sumDecimalMoneyStrings(
      group.entries
        .filter((e) => e.billable && e.billableAmount !== null)
        .map((e) => e.billableAmount as string),
    ),
  }));
  groups.sort((a, b) => {
    const projCmp = a.projectName.localeCompare(b.projectName);
    if (projCmp !== 0) return projCmp;
    return (a.userDisplayName ?? '').localeCompare(b.userDisplayName ?? '');
  });
  return groups;
}

export function countManagerApprovalItems(
  snapshot: CachedManagerApprovalsSnapshot | null | undefined,
): {
  total: number;
  timesheets: number;
  expenses: number;
  automations: number;
  changeOrders: number;
  workOrders: number;
  cashAdvances: number;
} {
  if (!snapshot) {
    return {
      total: 0,
      timesheets: 0,
      expenses: 0,
      automations: 0,
      changeOrders: 0,
      workOrders: 0,
      cashAdvances: 0,
    };
  }
  const timesheets = snapshot.timesheets.length;
  const expenses = snapshot.expenses.length;
  const automations = snapshot.automations.length;
  const changeOrders = snapshot.changeOrders?.length ?? 0;
  const workOrders = snapshot.workOrders?.length ?? 0;
  const cashAdvances = snapshot.cashAdvances?.length ?? 0;
  return {
    total: timesheets + expenses + automations + changeOrders + workOrders + cashAdvances,
    timesheets,
    expenses,
    automations,
    changeOrders,
    workOrders,
    cashAdvances,
  };
}

interface PaginatedTimeSummaryResult {
  projectCurrency: string | undefined;
  entries: ProjectTimeSummaryApiResult['entries'];
  truncated: boolean;
  pagePartialFailures: number;
}

async function fetchProjectTimeSummaryPages(
  client: Pick<ManagerApprovalsClient, 'projects'>,
  projectId: string,
  onKernelError?: (error: unknown) => void,
): Promise<PaginatedTimeSummaryResult> {
  const entries: ProjectTimeSummaryApiResult['entries'] = [];
  const seenIds = new Set<string>();
  let projectCurrency: string | undefined;
  let truncated = false;
  let pagePartialFailures = 0;

  for (let page = 0; page < MAX_TIMESHEET_PAGES_PER_PROJECT; page += 1) {
    let summary: ProjectTimeSummaryApiResult;
    try {
      summary = await client.projects.timeSummary({
        projectId,
        limit: APPROVAL_TIME_SUMMARY_LIMIT,
        ...(page > 0 ? { offset: page * APPROVAL_TIME_SUMMARY_LIMIT } : {}),
      });
    } catch (error) {
      if (page === 0) {
        throw error;
      }
      const mapped = normalizeManagerApprovalsError(error, onKernelError);
      if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
        throw error;
      }
      truncated = true;
      pagePartialFailures += 1;
      break;
    }

    if (projectCurrency === undefined && summary.projectCurrency) {
      projectCurrency = summary.projectCurrency;
    }
    for (const entry of summary.entries) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      entries.push(entry);
    }

    const offset = page * APPROVAL_TIME_SUMMARY_LIMIT;
    const hasMore =
      summary.hasMore !== undefined
        ? summary.hasMore === true
        : typeof summary.totalEntries === 'number'
          ? offset + summary.entries.length < summary.totalEntries
          : summary.entries.length >= APPROVAL_TIME_SUMMARY_LIMIT;
    if (!hasMore || summary.entries.length === 0) {
      break;
    }
    if (page === MAX_TIMESHEET_PAGES_PER_PROJECT - 1) {
      truncated = true;
    }
  }

  return {
    projectCurrency,
    entries,
    truncated,
    pagePartialFailures,
  };
}

interface PaginatedExpensesResult {
  projectCurrency: string | undefined;
  expenses: ProjectExpensesListApiResult['expenses'];
  truncated: boolean;
  pagePartialFailures: number;
}

async function fetchProjectExpensePages(
  client: Pick<ManagerApprovalsClient, 'projects'>,
  projectId: string,
  onKernelError?: (error: unknown) => void,
): Promise<PaginatedExpensesResult> {
  const expenses: ProjectExpensesListApiResult['expenses'] = [];
  const seenIds = new Set<string>();
  let projectCurrency: string | undefined;
  let truncated = false;
  let pagePartialFailures = 0;

  for (let page = 0; page < MAX_EXPENSE_PAGES_PER_PROJECT; page += 1) {
    const offset = page * APPROVAL_EXPENSES_LIST_LIMIT;
    let res: ProjectExpensesListApiResult;
    try {
      res = await client.projects.expenses.list({
        projectId,
        limit: APPROVAL_EXPENSES_LIST_LIMIT,
        ...(page > 0 ? { offset } : {}),
      });
    } catch (error) {
      if (page === 0) {
        throw error;
      }
      const mapped = normalizeManagerApprovalsError(error, onKernelError);
      if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
        throw error;
      }
      truncated = true;
      pagePartialFailures += 1;
      break;
    }

    if (projectCurrency === undefined && res.projectCurrency) {
      projectCurrency = res.projectCurrency;
    }
    for (const exp of res.expenses) {
      if (seenIds.has(exp.id)) continue;
      seenIds.add(exp.id);
      expenses.push(exp);
    }

    const hasMore =
      res.hasMore !== undefined
        ? res.hasMore === true
        : typeof res.totalCount === 'number'
          ? offset + res.expenses.length < res.totalCount
          : res.expenses.length >= APPROVAL_EXPENSES_LIST_LIMIT;
    if (!hasMore || res.expenses.length === 0) {
      break;
    }
    if (page === MAX_EXPENSE_PAGES_PER_PROJECT - 1) {
      truncated = true;
    }
  }

  return {
    projectCurrency,
    expenses,
    truncated,
    pagePartialFailures,
  };
}

interface PaginatedWorkOrdersResult {
  financeEnabled: boolean;
  items: ProjectWorkOrdersListApiResult['items'];
  truncated: boolean;
  pagePartialFailures: number;
}

async function fetchProjectWorkOrderPages(
  workOrdersApi: NonNullable<ManagerApprovalsClient['projects']['workOrders']>,
  projectId: string,
  onKernelError?: (error: unknown) => void,
): Promise<PaginatedWorkOrdersResult> {
  const items: ProjectWorkOrdersListApiResult['items'] = [];
  const seenIds = new Set<string>();
  let financeEnabled = true;
  let truncated = false;
  let pagePartialFailures = 0;

  for (let page = 0; page < MAX_WORK_ORDER_PAGES_PER_PROJECT; page += 1) {
    const offset = page * APPROVAL_WORK_ORDERS_LIST_LIMIT;
    let res: ProjectWorkOrdersListApiResult;
    try {
      res = await workOrdersApi.list({
        projectId,
        status: 'submitted',
        limit: APPROVAL_WORK_ORDERS_LIST_LIMIT,
        ...(page > 0 ? { offset } : {}),
      });
    } catch (error) {
      if (page === 0) {
        throw error;
      }
      const mapped = normalizeManagerApprovalsError(error, onKernelError);
      if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
        throw error;
      }
      truncated = true;
      pagePartialFailures += 1;
      break;
    }

    if (page === 0) {
      financeEnabled = res.financeEnabled;
    }
    for (const item of res.items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }

    const hasMore =
      typeof res.total === 'number'
        ? offset + res.items.length < res.total
        : res.items.length >= APPROVAL_WORK_ORDERS_LIST_LIMIT;
    if (!hasMore || res.items.length === 0) {
      break;
    }
    if (page === MAX_WORK_ORDER_PAGES_PER_PROJECT - 1) {
      truncated = true;
    }
  }

  return { financeEnabled, items, truncated, pagePartialFailures };
}

interface PaginatedCashAdvancesResult {
  projectCurrency: string | undefined;
  items: ProjectCashAdvancesListApiResult['items'];
  truncated: boolean;
  pagePartialFailures: number;
}

async function fetchProjectCashAdvancePages(
  cashAdvancesApi: NonNullable<ManagerApprovalsClient['projects']['cashAdvances']>,
  projectId: string,
  onKernelError?: (error: unknown) => void,
): Promise<PaginatedCashAdvancesResult> {
  const items: ProjectCashAdvancesListApiResult['items'] = [];
  const seenIds = new Set<string>();
  let projectCurrency: string | undefined;
  let truncated = false;
  let pagePartialFailures = 0;

  for (let page = 0; page < MAX_CASH_ADVANCE_PAGES_PER_PROJECT; page += 1) {
    const offset = page * APPROVAL_CASH_ADVANCES_LIST_LIMIT;
    let res: ProjectCashAdvancesListApiResult;
    try {
      res = await cashAdvancesApi.list({
        projectId,
        limit: APPROVAL_CASH_ADVANCES_LIST_LIMIT,
        ...(page > 0 ? { offset } : {}),
      });
    } catch (error) {
      if (page === 0) {
        throw error;
      }
      const mapped = normalizeManagerApprovalsError(error, onKernelError);
      if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
        throw error;
      }
      truncated = true;
      pagePartialFailures += 1;
      break;
    }

    if (projectCurrency === undefined && res.projectCurrency) {
      projectCurrency = res.projectCurrency;
    }
    for (const item of res.items) {
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }

    const hasMore =
      res.hasMore !== undefined
        ? res.hasMore === true
        : typeof res.totalCount === 'number'
          ? offset + res.items.length < res.totalCount
          : res.items.length >= APPROVAL_CASH_ADVANCES_LIST_LIMIT;
    if (!hasMore || res.items.length === 0) {
      break;
    }
    if (page === MAX_CASH_ADVANCE_PAGES_PER_PROJECT - 1) {
      truncated = true;
    }
  }

  return { projectCurrency, items, truncated, pagePartialFailures };
}

export async function loadManagerApprovalsFromServer(input: {
  client: ManagerApprovalsClient;
  role: string | null | undefined;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  preloadedProjects?: readonly ManageableProjectCandidate[] | null;
  now?: number;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalsLoadOutcome> {
  if (!canUseTeamwork(input.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }

  const isOrgManager = isOrgManagerRole(input.role);

  // Strict zero-RPC client gate when preloaded projects prove this non-manager cannot manage any project.
  if (input.preloadedProjects !== undefined && input.preloadedProjects !== null) {
    if (!canAccessManagerApprovals({ role: input.role, projects: input.preloadedProjects })) {
      return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
    }
  }

  let candidateProjects: ManageableProjectCandidate[];
  if (input.preloadedProjects !== undefined && input.preloadedProjects !== null) {
    candidateProjects = [...input.preloadedProjects];
  } else {
    try {
      const listRes = await input.client.projects.list({
        status: ['active', 'on_hold'],
        limit: APPROVAL_PROJECTS_FETCH_LIMIT,
      });
      candidateProjects = listRes.projects.map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        canManage: p.canManage,
      }));
    } catch (error) {
      return normalizeManagerApprovalsError(error, input.onKernelError);
    }
  }

  if (!canAccessManagerApprovals({ role: input.role, projects: candidateProjects })) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }

  const { selected, totalManageable, truncated } = selectManageableApprovalProjects(
    candidateProjects,
    MAX_APPROVAL_PROJECTS,
  );

  const savedAt = input.now ?? Date.now();
  if (selected.length === 0) {
    if (!isOrgManager) {
      return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
    }
    return {
      ok: true,
      partial: false,
      value: {
        v: 1,
        serverUrl: input.serverUrl,
        orgId: input.orgId,
        orgSlug: input.orgSlug,
        userId: input.userId,
        isManagerScoped: true,
        savedAt,
        financeEnabled: true,
        orgBaseCurrency: null,
        projects: [],
        truncated: false,
        timesheetsTruncated: false,
        expensesTruncated: false,
        changeOrdersTruncated: false,
        workOrdersTruncated: false,
        cashAdvancesTruncated: false,
        totalManageableProjects: 0,
        partialFailureCount: 0,
        timesheets: [],
        expenses: [],
        automations: [],
        changeOrders: [],
        workOrders: [],
        cashAdvances: [],
      },
    };
  }

  const changeOrdersApi = input.client.projects.changeOrders;
  const workOrdersApi = input.client.projects.workOrders;
  const cashAdvancesApi = input.client.projects.cashAdvances;

  // Fan out bounded multi-project reads + pending inbox + org base currency concurrently in one parallel wave.
  const [perProjectSettled, inboxSettled, orgSettled] = await Promise.all([
    Promise.all(
      selected.map(async (project) => {
        const [timeRes, expRes, autoRes, coRes, woRes, caRes] = await Promise.allSettled([
          fetchProjectTimeSummaryPages(input.client, project.id, input.onKernelError),
          fetchProjectExpensePages(input.client, project.id, input.onKernelError),
          input.client.projects.automations.proposalsList({
            projectId: project.id,
            status: 'pending',
            limit: APPROVAL_AUTOMATIONS_LIST_LIMIT,
          }),
          changeOrdersApi
            ? changeOrdersApi.list({ projectId: project.id })
            : Promise.resolve(null),
          workOrdersApi
            ? fetchProjectWorkOrderPages(workOrdersApi, project.id, input.onKernelError)
            : Promise.resolve(null),
          cashAdvancesApi
            ? fetchProjectCashAdvancePages(cashAdvancesApi, project.id, input.onKernelError)
            : Promise.resolve(null),
        ]);
        return { project, timeRes, expRes, autoRes, coRes, woRes, caRes };
      }),
    ),
    Promise.allSettled([input.client.inbox.list({ status: 'pending' })]),
    Promise.allSettled([input.client.org ? input.client.org.get() : Promise.resolve(null)]),
  ]);

  // Escalate auth or MFA errors immediately before aggregating partial state.
  let moduleDisabledCount = 0;
  let offlineCount = 0;
  let totalPerProjectCalls = 0;
  let successCount = 0;
  let partialFailureCount = 0;

  for (const row of perProjectSettled) {
    if (row.timeRes.status === 'fulfilled') {
      partialFailureCount += row.timeRes.value.pagePartialFailures;
    }
    if (row.expRes.status === 'fulfilled') {
      partialFailureCount += row.expRes.value.pagePartialFailures;
    }
    if (row.woRes.status === 'fulfilled' && row.woRes.value) {
      partialFailureCount += row.woRes.value.pagePartialFailures;
    }
    if (row.caRes.status === 'fulfilled' && row.caRes.value) {
      partialFailureCount += row.caRes.value.pagePartialFailures;
    }
    const outcomes: Array<PromiseSettledResult<unknown>> = [row.timeRes, row.expRes, row.autoRes];
    if (changeOrdersApi) outcomes.push(row.coRes);
    if (workOrdersApi) outcomes.push(row.woRes);
    if (cashAdvancesApi) outcomes.push(row.caRes);

    for (const outcome of outcomes) {
      totalPerProjectCalls += 1;
      if (outcome.status === 'fulfilled') {
        successCount += 1;
      } else {
        const mapped = normalizeManagerApprovalsError(outcome.reason, input.onKernelError);
        if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
          return mapped;
        }
        if (mapped.kind === 'module-disabled') {
          moduleDisabledCount += 1;
        } else if (mapped.kind === 'offline') {
          offlineCount += 1;
        }
        partialFailureCount += 1;
      }
    }
  }

  let orgBaseCurrency: string | null = null;
  const orgOutcome = orgSettled[0];
  if (orgOutcome && orgOutcome.status === 'fulfilled' && orgOutcome.value) {
    const rawBase = orgOutcome.value.baseCurrency;
    if (typeof rawBase === 'string' && rawBase.trim().length > 0) {
      orgBaseCurrency = rawBase.trim().toUpperCase();
    }
  } else if (orgOutcome && orgOutcome.status === 'rejected') {
    const mapped = normalizeManagerApprovalsError(orgOutcome.reason, input.onKernelError);
    if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
      return mapped;
    }
  }

  let anyFinanceDisabled = false;
  const inboxOutcome = inboxSettled[0];
  const pendingInboxById = new Map<string, CachedExpensePendingInboxProposal>();
  if (inboxOutcome && inboxOutcome.status === 'fulfilled') {
    for (const item of inboxOutcome.value) {
      if (item.status !== 'pending') continue;
      // Only match Finance voucher/journal proposals to project expenses, never unrelated inbox kinds.
      if (!item.kind.startsWith('finance.')) continue;
      pendingInboxById.set(item.id, {
        id: item.id,
        revision: item.revision,
        title: item.title,
        total: item.total,
        status: item.status,
        canApprove: null,
        approveReason: null,
        canReject: null,
      });
    }
  } else if (inboxOutcome && inboxOutcome.status === 'rejected') {
    const mapped = normalizeManagerApprovalsError(inboxOutcome.reason, input.onKernelError);
    if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
      return mapped;
    }
    if (mapped.kind === 'module-disabled') {
      anyFinanceDisabled = true;
    } else if (mapped.kind !== 'forbidden') {
      partialFailureCount += 1;
    }
  }

  if (successCount === 0 && totalPerProjectCalls > 0) {
    if (moduleDisabledCount === totalPerProjectCalls) {
      return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
    }
    if (offlineCount === totalPerProjectCalls) {
      return { ok: false, kind: 'offline', code: null, message: null };
    }
    return { ok: false, kind: 'generic', code: null, message: null };
  }

  // Fetch live Finance voucher status in contract-bounded chunks (<= 50 ids per call)
  // for projects with unbooked or proposed expenses.
  const liveStatusBatches: Array<{
    projectId: string;
    expenseIds: string[];
  }> = [];
  for (const row of perProjectSettled) {
    if (row.expRes.status !== 'fulfilled') continue;
    const candidateIds = row.expRes.value.expenses
      .filter(
        (e) =>
          e.canManage &&
          (e.voucherHandoffStatus === 'none' || e.voucherHandoffStatus === 'proposed'),
      )
      .map((e) => e.id);
    for (let i = 0; i < candidateIds.length; i += APPROVAL_EXPENSES_LIST_LIMIT) {
      liveStatusBatches.push({
        projectId: row.project.id,
        expenseIds: candidateIds.slice(i, i + APPROVAL_EXPENSES_LIST_LIMIT),
      });
    }
  }

  const liveStatusByProject = new Map<
    string,
    {
      financeEnabled: boolean;
      byExpenseId: Map<string, ProjectExpensesLiveFinanceStatusApiResult['items'][number]>;
    }
  >();

  if (liveStatusBatches.length > 0) {
    const liveSettled = await Promise.all(
      liveStatusBatches.map(async (target) => {
        try {
          const res = await input.client.projects.expenses.liveFinanceStatus({
            projectId: target.projectId,
            expenseIds: target.expenseIds,
          });
          return { ok: true as const, projectId: target.projectId, value: res };
        } catch (error) {
          return { ok: false as const, projectId: target.projectId, error };
        }
      }),
    );

    for (const item of liveSettled) {
      if (item.ok) {
        if (!item.value.financeEnabled) {
          anyFinanceDisabled = true;
        }
        const existing = liveStatusByProject.get(item.projectId);
        if (existing) {
          existing.financeEnabled = existing.financeEnabled && item.value.financeEnabled;
          for (const it of item.value.items) {
            existing.byExpenseId.set(it.expenseId, it);
          }
        } else {
          liveStatusByProject.set(item.projectId, {
            financeEnabled: item.value.financeEnabled,
            byExpenseId: new Map(item.value.items.map((it) => [it.expenseId, it])),
          });
        }
      } else {
        const mapped = normalizeManagerApprovalsError(item.error, input.onKernelError);
        if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
          return mapped;
        }
        if (mapped.kind === 'module-disabled') {
          anyFinanceDisabled = true;
        } else {
          partialFailureCount += 1;
        }
      }
    }
  }

  // Fetch live Finance status in contract-bounded chunks (<= 50 ids per call)
  // for cash advances awaiting Finance payout or settlement handoff.
  const liveCashAdvanceBatches: Array<{
    projectId: string;
    advanceIds: string[];
  }> = [];
  if (cashAdvancesApi) {
    for (const row of perProjectSettled) {
      if (row.caRes.status !== 'fulfilled' || !row.caRes.value) continue;
      const candidateIds = row.caRes.value.items
        .filter((adv) => adv.canManage && adv.status !== 'cancelled')
        .map((adv) => adv.id);
      for (let i = 0; i < candidateIds.length; i += MAX_CASH_ADVANCE_LIVE_STATUS_BATCH) {
        liveCashAdvanceBatches.push({
          projectId: row.project.id,
          advanceIds: candidateIds.slice(i, i + MAX_CASH_ADVANCE_LIVE_STATUS_BATCH),
        });
      }
    }
  }

  const liveCashAdvanceByProject = new Map<
    string,
    {
      financeEnabled: boolean;
      byAdvanceId: Map<string, ProjectCashAdvancesLiveFinanceStatusApiResult['items'][number]>;
    }
  >();

  if (cashAdvancesApi && liveCashAdvanceBatches.length > 0) {
    const liveCaSettled = await Promise.all(
      liveCashAdvanceBatches.map(async (target) => {
        try {
          const res = await cashAdvancesApi.liveFinanceStatus({
            projectId: target.projectId,
            advanceIds: target.advanceIds,
          });
          return { ok: true as const, projectId: target.projectId, value: res };
        } catch (error) {
          return { ok: false as const, projectId: target.projectId, error };
        }
      }),
    );

    for (const item of liveCaSettled) {
      if (item.ok) {
        if (!item.value.financeEnabled) {
          anyFinanceDisabled = true;
        }
        const existing = liveCashAdvanceByProject.get(item.projectId);
        if (existing) {
          existing.financeEnabled = existing.financeEnabled && item.value.financeEnabled;
          for (const it of item.value.items) {
            existing.byAdvanceId.set(it.advanceId, it);
          }
        } else {
          liveCashAdvanceByProject.set(item.projectId, {
            financeEnabled: item.value.financeEnabled,
            byAdvanceId: new Map(item.value.items.map((it) => [it.advanceId, it])),
          });
        }
      } else {
        const mapped = normalizeManagerApprovalsError(item.error, input.onKernelError);
        if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
          return mapped;
        }
        if (mapped.kind === 'module-disabled') {
          anyFinanceDisabled = true;
        } else {
          partialFailureCount += 1;
        }
      }
    }
  }

  // Pre-check server four-eyes / eligibility status (`canApprove`, `approveReason`, `canReject`)
  // for matched pending Finance vouchers (expenses and cash advances, bounded to avoid N+1 fan-out;
  // vouchers beyond MAX_PENDING_VOUCHER_DETAIL_PRECHECKS retain `canApprove: null` and rely on
  // server enforcement + client recovery on FOUR_EYES_REQUIRED / NOT_ELIGIBLE).
  if (input.client.inbox.get && pendingInboxById.size > 0) {
    const matchedPendingProposalIds = new Set<string>();
    for (const row of perProjectSettled) {
      if (row.expRes.status === 'fulfilled') {
        const liveForProject = liveStatusByProject.get(row.project.id);
        for (const exp of row.expRes.value.expenses) {
          if (!exp.canManage) continue;
          if (exp.voucherHandoffStatus !== 'none' && exp.voucherHandoffStatus !== 'proposed') {
            continue;
          }
          const live = liveForProject?.byExpenseId.get(exp.id) ?? null;
          const effectiveVoucherStatus: CachedExpenseEffectiveStatus =
            live?.effectiveVoucherStatus ?? (exp.voucherHandoffStatus === 'none' ? 'none' : 'pending');
          if (effectiveVoucherStatus === 'posted' || effectiveVoucherStatus === 'approved') {
            continue;
          }
          const proposalId = live?.financeVoucherProposalId ?? exp.financeVoucherProposalId;
          if (proposalId && pendingInboxById.has(proposalId)) {
            matchedPendingProposalIds.add(proposalId);
            if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
              break;
            }
          }
        }
      }
      if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
        break;
      }
      if (row.caRes.status === 'fulfilled' && row.caRes.value) {
        const liveCaForProject = liveCashAdvanceByProject.get(row.project.id);
        for (const adv of row.caRes.value.items) {
          if (!adv.canManage || adv.status === 'cancelled') continue;
          const live = liveCaForProject?.byAdvanceId.get(adv.id) ?? null;
          const advProposalId = live?.financeAdvanceProposalId ?? adv.financeAdvanceProposalId;
          if (advProposalId && pendingInboxById.has(advProposalId)) {
            matchedPendingProposalIds.add(advProposalId);
            if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
              break;
            }
          }
          for (const claim of live?.settlementClaims ?? []) {
            if (claim.financeClaimProposalId && pendingInboxById.has(claim.financeClaimProposalId)) {
              matchedPendingProposalIds.add(claim.financeClaimProposalId);
              if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
                break;
              }
            }
          }
          if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
            break;
          }
        }
      }
      if (matchedPendingProposalIds.size >= MAX_PENDING_VOUCHER_DETAIL_PRECHECKS) {
        break;
      }
    }

    if (matchedPendingProposalIds.size > 0) {
      const inboxGet = input.client.inbox.get;
      const detailResults = await Promise.all(
        Array.from(matchedPendingProposalIds).map(async (id) => {
          try {
            const detail = await inboxGet({ id });
            return { ok: true as const, id, detail };
          } catch (error) {
            return { ok: false as const, id, error };
          }
        }),
      );

      for (const res of detailResults) {
        if (res.ok) {
          const existing = pendingInboxById.get(res.id);
          if (!existing) continue;
          if (res.detail.status !== 'pending') {
            pendingInboxById.delete(res.id);
            continue;
          }
          pendingInboxById.set(res.id, {
            id: res.detail.id,
            revision: res.detail.revision,
            title: res.detail.title || existing.title,
            total: res.detail.total ?? existing.total,
            status: res.detail.status,
            canApprove: res.detail.canApprove,
            approveReason: res.detail.approveReason,
            canReject: res.detail.canReject,
          });
        } else {
          const mapped = normalizeManagerApprovalsError(res.error, input.onKernelError);
          if (mapped.kind === 'auth' || mapped.kind === 'mfa') {
            return mapped;
          }
        }
      }
    }
  }

  const projects: CachedManagerApprovalProject[] = [];
  const timesheets: CachedSubmittedTimeEntry[] = [];
  const expenses: CachedManagerApprovalExpense[] = [];
  const automations: CachedAutomationProposal[] = [];
  const changeOrders: CachedManagerApprovalChangeOrder[] = [];
  const workOrders: CachedManagerApprovalWorkOrder[] = [];
  const cashAdvances: CachedManagerApprovalCashAdvance[] = [];
  let timesheetsTruncated = false;
  let expensesTruncated = false;
  let workOrdersTruncated = false;
  let cashAdvancesTruncated = false;

  for (const row of perProjectSettled) {
    const currencyFromTime =
      row.timeRes.status === 'fulfilled' ? row.timeRes.value.projectCurrency : undefined;
    const currencyFromExp =
      row.expRes.status === 'fulfilled' ? row.expRes.value.projectCurrency : undefined;
    const projectCurrency = (currencyFromExp ?? currencyFromTime ?? 'VND').toUpperCase();

    projects.push({
      id: row.project.id,
      name: row.project.name,
      status: row.project.status,
      currency: projectCurrency,
    });

    if (row.timeRes.status === 'fulfilled') {
      const summary = row.timeRes.value;
      if (summary.truncated) {
        timesheetsTruncated = true;
      }
      for (const entry of summary.entries) {
        if (
          entry.approvalStatus !== 'submitted' ||
          entry.running ||
          !entry.canManage ||
          isTimeEntryHandoffLocked(entry)
        ) {
          continue;
        }
        timesheets.push({
          id: entry.id,
          projectId: row.project.id,
          projectName: row.project.name,
          taskId: entry.taskId,
          taskTitle: entry.taskTitle,
          userId: entry.userId,
          userDisplayName: entry.userDisplayName,
          startedAt: entry.startedAt,
          endedAt: entry.endedAt,
          durationMinutes: entry.durationMinutes ?? 0,
          billable: entry.billable,
          hourlyRate: entry.hourlyRate,
          billableAmount: entry.billableAmount,
          currency: (summary.projectCurrency ?? projectCurrency).toUpperCase(),
          note: entry.note,
          submittedAt: entry.submittedAt ?? null,
          canApprove: canApproveSubmittedTimeEntry(input.role, input.userId, entry.userId),
        });
      }
    }

    if (row.expRes.status === 'fulfilled') {
      if (row.expRes.value.truncated) {
        expensesTruncated = true;
      }
      const liveForProject = liveStatusByProject.get(row.project.id);
      const financeEnabledForProject = liveForProject ? liveForProject.financeEnabled : !anyFinanceDisabled;
      for (const exp of row.expRes.value.expenses) {
        if (!exp.canManage) continue;
        if (exp.voucherHandoffStatus !== 'none' && exp.voucherHandoffStatus !== 'proposed') {
          continue;
        }
        const live = liveForProject?.byExpenseId.get(exp.id) ?? null;
        const effectiveVoucherStatus: CachedExpenseEffectiveStatus =
          live?.effectiveVoucherStatus ?? (exp.voucherHandoffStatus === 'none' ? 'none' : 'pending');
        // Exclude already-posted vouchers that drifted from the list status.
        if (effectiveVoucherStatus === 'posted' || effectiveVoucherStatus === 'approved') {
          continue;
        }
        const proposalId = live?.financeVoucherProposalId ?? exp.financeVoucherProposalId;
        const pendingInboxProposal = proposalId ? (pendingInboxById.get(proposalId) ?? null) : null;
        expenses.push({
          id: exp.id,
          projectId: row.project.id,
          projectName: row.project.name,
          category: exp.category,
          title: exp.title,
          vendorName: exp.vendorName,
          incurredOn: exp.incurredOn,
          amount: exp.amount,
          currency: exp.currency,
          billable: exp.billable,
          voucherHandoffStatus: exp.voucherHandoffStatus,
          financeVoucherProposalId: proposalId,
          effectiveVoucherStatus,
          proposalStatus: live?.proposalStatus ?? null,
          proposalDecisionNote: live?.proposalDecisionNote ?? null,
          canResetProposal: live?.canResetProposal === true,
          financeEnabled: financeEnabledForProject,
          pendingInboxProposal,
          note: exp.note,
          createdByDisplayName: exp.createdByDisplayName,
        });
      }
    }

    if (row.autoRes.status === 'fulfilled') {
      for (const proposal of row.autoRes.value.proposals) {
        if (proposal.status !== 'pending') continue;
        const payloadFullText = extractAutomationFullText(proposal.actionType, proposal.payload);
        automations.push({
          id: proposal.id,
          projectId: row.project.id,
          projectName: row.project.name,
          taskId: proposal.taskId,
          taskKey: proposal.taskKey ?? null,
          taskTitle: proposal.taskTitle ?? null,
          ruleName: proposal.ruleName ?? null,
          actionType: proposal.actionType,
          title: proposal.title,
          reason: proposal.reason,
          payloadSummary: summarizeAutomationPayload(proposal.actionType, proposal.payload),
          payloadFullText,
          payloadTruncated: false,
          tainted: true,
          expiresAt: proposal.expiresAt,
          createdAt: proposal.createdAt,
          updatedAt: proposal.updatedAt,
        });
      }
    }

    if (row.coRes.status === 'fulfilled' && row.coRes.value) {
      const coList = row.coRes.value;
      for (const co of coList.items) {
        if (co.status !== 'draft' && co.status !== 'sent' && co.status !== 'approved') {
          continue;
        }
        changeOrders.push({
          id: co.id,
          projectId: row.project.id,
          projectName: row.project.name,
          code: co.code,
          seqNo: co.seqNo,
          title: co.title,
          description: co.description,
          amountDelta: coList.moneyVisible ? co.amountDelta : null,
          currency: (co.currency ?? coList.currency ?? projectCurrency).toUpperCase(),
          hoursDeltaMinutes: co.hoursDeltaMinutes,
          scheduleDeltaDays: co.scheduleDeltaDays,
          status: co.status,
          approvedVia: co.approvedVia,
          esignEnvelopeId: co.esignEnvelopeId,
          decisionNote: co.decisionNote,
          decidedByName: co.decidedByName,
          decidedAt: co.decidedAt,
          tainted: co.tainted,
          createdAt: co.createdAt,
          updatedAt: co.updatedAt,
        });
      }
    }

    if (row.woRes.status === 'fulfilled' && row.woRes.value) {
      const woList = row.woRes.value;
      if (woList.truncated) {
        workOrdersTruncated = true;
      }
      for (const wo of woList.items) {
        if (wo.status !== 'submitted') continue;
        workOrders.push({
          id: wo.id,
          projectId: row.project.id,
          projectName: row.project.name,
          vendorName: wo.vendorName,
          vendorKind: wo.vendorKind,
          vendorPartyId: wo.vendorPartyId,
          title: wo.title,
          agreedAmount: wo.agreedAmount,
          latestClaimedAmount: wo.latestClaimedAmount,
          currency: (wo.currency ?? projectCurrency).toUpperCase(),
          vatRate: wo.vatRate,
          dueOn: wo.dueOn,
          status: 'submitted',
          latestRoundNo: wo.latestRoundNo,
          pitReminderRequired: wo.pitReminderRequired,
          financeEnabled: woList.financeEnabled,
          createdAt: wo.createdAt,
          updatedAt: wo.updatedAt,
        });
      }
    }

    if (row.caRes.status === 'fulfilled' && row.caRes.value) {
      const caList = row.caRes.value;
      if (caList.truncated) {
        cashAdvancesTruncated = true;
      }
      const liveCaForProject = liveCashAdvanceByProject.get(row.project.id);
      const financeEnabledForProject = liveCaForProject
        ? liveCaForProject.financeEnabled
        : !anyFinanceDisabled;
      for (const adv of caList.items) {
        if (!adv.canManage || adv.status === 'cancelled') continue;
        const live = liveCaForProject?.byAdvanceId.get(adv.id) ?? null;
        const advProposalId = live?.financeAdvanceProposalId ?? adv.financeAdvanceProposalId;
        const advProposalStatus = live?.financeAdvanceProposalStatus ?? null;
        const isAdvancePending =
          advProposalId !== null &&
          (advProposalStatus === 'pending' ||
            (advProposalStatus === null && pendingInboxById.has(advProposalId)));
        const isAdvanceRejected =
          advProposalId !== null &&
          (advProposalStatus === 'rejected' ||
            advProposalStatus === 'expired' ||
            advProposalStatus === 'failed' ||
            advProposalStatus === 'cancelled');

        const settlementClaims = live?.settlementClaims ?? [];
        const pendingSettlementClaim =
          settlementClaims.find(
            (claim) =>
              claim.financeClaimProposalId !== null &&
              (claim.financeClaimProposalStatus === 'pending' ||
                (claim.financeClaimProposalStatus === null &&
                  pendingInboxById.has(claim.financeClaimProposalId))),
          ) ?? null;
        const pendingSettlementProposalId =
          pendingSettlementClaim?.financeClaimProposalId ?? null;
        const rejectedOrBlockedSettlementClaim =
          settlementClaims.find(
            (claim) =>
              claim.financeClaimStatus === 'draft' ||
              claim.financeClaimStatus === 'pending_approval' ||
              claim.financeClaimProposalStatus === 'pending' ||
              claim.financeClaimProposalStatus === 'approved' ||
              claim.financeClaimProposalStatus === 'rejected' ||
              claim.financeClaimProposalStatus === 'cancelled' ||
              claim.financeClaimProposalStatus === 'failed' ||
              claim.financeClaimProposalStatus === 'expired',
          ) ?? null;

        let financeStage: CachedCashAdvanceFinanceStage | null = null;
        let pendingInboxProposal: CachedExpensePendingInboxProposal | null = null;
        if (isAdvancePending && advProposalId) {
          financeStage = 'advance_pending';
          pendingInboxProposal = pendingInboxById.get(advProposalId) ?? null;
        } else if (pendingSettlementProposalId) {
          financeStage = 'settlement_pending';
          pendingInboxProposal = pendingInboxById.get(pendingSettlementProposalId) ?? null;
        } else if (isAdvanceRejected) {
          financeStage = 'advance_rejected';
        } else if (adv.financeAdvanceId === null && adv.status !== 'settled') {
          financeStage = 'unbridged';
        } else if (adv.financeAdvanceId !== null && rejectedOrBlockedSettlementClaim !== null) {
          financeStage = 'settlement_rejected';
        } else if (
          adv.financeAdvanceId !== null &&
          adv.unbridgedReceiptCount > 0 &&
          (live === null ||
            live.financeAdvanceStatus === 'disbursed' ||
            live.financeAdvanceStatus === 'partially_settled')
        ) {
          financeStage = 'settlement_ready';
        }

        if (!financeStage) continue;

        cashAdvances.push({
          id: adv.id,
          projectId: row.project.id,
          projectName: row.project.name,
          recipientPartyId: adv.recipientPartyId,
          recipientName: adv.recipientName,
          purpose: adv.purpose,
          advanceDate: adv.advanceDate,
          dueDate: adv.dueDate,
          amount: adv.amount,
          settledExpenseAmount: adv.settledExpenseAmount,
          returnedCashAmount: adv.returnedCashAmount,
          overspendReimbursedAmount: adv.overspendReimbursedAmount,
          openRemainingAmount: adv.openRemainingAmount,
          currency: (adv.currency ?? caList.projectCurrency ?? projectCurrency).toUpperCase(),
          status: adv.status,
          isOverdue: adv.isOverdue,
          financeStage,
          financeEnabled: financeEnabledForProject,
          financeAdvanceId: live?.financeAdvanceId ?? adv.financeAdvanceId,
          financeAdvanceStatus: live?.financeAdvanceStatus ?? null,
          financeAdvanceCurrency: live?.financeAdvanceCurrency ?? null,
          financeAdvanceProposalId: advProposalId,
          financeAdvanceProposalStatus: advProposalStatus,
          financeAdvanceDecisionNote:
            live?.financeAdvanceDecisionNote ??
            rejectedOrBlockedSettlementClaim?.financeClaimDecisionNote ??
            null,
          unbridgedReceiptCount: adv.unbridgedReceiptCount,
          unbridgedCashReturnCount: adv.unbridgedCashReturnCount,
          pendingSettlementProposalId,
          pendingInboxProposal,
          note: adv.note,
          updatedAt: adv.updatedAt,
        });
      }
    }
  }

  const coStatusRank: Record<CachedChangeOrderPendingStatus, number> = {
    approved: 0,
    sent: 1,
    draft: 2,
  };
  timesheets.sort((a, b) => (b.submittedAt ?? b.startedAt).localeCompare(a.submittedAt ?? a.startedAt));
  expenses.sort((a, b) => b.incurredOn.localeCompare(a.incurredOn));
  automations.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  changeOrders.sort((a, b) => {
    const rankCmp = coStatusRank[a.status] - coStatusRank[b.status];
    if (rankCmp !== 0) return rankCmp;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  workOrders.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  cashAdvances.sort((a, b) => {
    if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
    const dateCmp = b.advanceDate.localeCompare(a.advanceDate);
    if (dateCmp !== 0) return dateCmp;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return {
    ok: true,
    partial: partialFailureCount > 0,
    value: {
      v: 1,
      serverUrl: input.serverUrl,
      orgId: input.orgId,
      orgSlug: input.orgSlug,
      userId: input.userId,
      isManagerScoped: true,
      savedAt,
      financeEnabled: !anyFinanceDisabled,
      orgBaseCurrency,
      projects,
      truncated,
      timesheetsTruncated,
      expensesTruncated,
      changeOrdersTruncated: false,
      workOrdersTruncated,
      cashAdvancesTruncated,
      totalManageableProjects: totalManageable,
      partialFailureCount,
      timesheets,
      expenses,
      automations,
      changeOrders,
      workOrders,
      cashAdvances,
    },
  };
}

export async function decideTimesheetsOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  entryIds: readonly string[];
  decision: 'approve' | 'reject_to_draft';
  note?: string;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectTimeBatchApproveApiResult>> {
  const uniqueIds = Array.from(new Set(input.entryIds.filter((id) => id.trim().length > 0)));
  if (uniqueIds.length === 0 || uniqueIds.length > MAX_TIMESHEET_BATCH_SIZE) {
    return { ok: false, kind: 'generic', code: 'INVALID_BATCH', message: null };
  }

  let noteToSend: string | undefined;
  if (input.decision === 'reject_to_draft') {
    const validated = validateTimesheetRejectionNote(input.note ?? '');
    if (!validated.ok) {
      return {
        ok: false,
        kind: 'generic',
        code: 'TIME_ENTRY_REJECTION_NOTE_REQUIRED',
        message: null,
      };
    }
    noteToSend = validated.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.timesheet.batchApprove({
      entryIds: uniqueIds,
      decision: input.decision,
      ...(noteToSend !== undefined ? { note: noteToSend } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function proposeExpenseFinanceVoucherOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  expenseId: string;
  mode?: 'cash_voucher' | 'journal_voucher';
  exchangeRate?: string | null;
  description?: string;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectExpenseProposeVoucherApiResult>> {
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  const trimmedDesc = input.description?.trim();
  const trimmedRate = input.exchangeRate?.trim();
  try {
    const value = await input.client.projects.expenses.proposeFinanceVoucher({
      projectId: input.projectId,
      expenseId: input.expenseId,
      mode: input.mode ?? 'cash_voucher',
      ...(trimmedRate ? { exchangeRate: trimmedRate } : {}),
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function resetExpenseRejectedProposalOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  expenseId: string;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectExpenseResetRejectedApiResult>> {
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.expenses.resetRejectedProposal({
      projectId: input.projectId,
      expenseId: input.expenseId,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function approveExpenseFinanceVoucherOnServer(input: {
  client: LudyClient;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  proposalId: string;
  revision: number;
  prompt: string;
  note?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}) {
  return approveInboxProposal(
    {
      client: input.client,
      stepUp: input.stepUp,
      crypto: input.crypto,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
    },
    {
      id: input.proposalId,
      revision: input.revision,
      prompt: input.prompt,
      note: input.note,
      idempotencyKey: input.idempotencyKey,
    },
  );
}

export async function rejectExpenseFinanceVoucherOnServer(input: {
  client: LudyClient;
  proposalId: string;
  reason?: string;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}) {
  return rejectInboxProposal(
    {
      client: input.client,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
    },
    {
      id: input.proposalId,
      reason: input.reason,
    },
  );
}

export async function approveAutomationProposalOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  proposalId: string;
  expectedUpdatedAt?: string | null;
  decisionNote?: string;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectAutomationProposalApproveApiResult>> {
  const noteCheck = validateAutomationDecisionNote(input.decisionNote ?? '');
  if (!noteCheck.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_DECISION_NOTE', message: null };
  }
  const trimmedExpectedUpdatedAt = input.expectedUpdatedAt?.trim();
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.automations.proposalApprove({
      projectId: input.projectId,
      proposalId: input.proposalId,
      ...(trimmedExpectedUpdatedAt ? { expectedUpdatedAt: trimmedExpectedUpdatedAt } : {}),
      ...(noteCheck.value !== undefined ? { decisionNote: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function rejectAutomationProposalOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  proposalId: string;
  decisionNote?: string;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectAutomationProposalRejectApiResult>> {
  const noteCheck = validateAutomationDecisionNote(input.decisionNote ?? '');
  if (!noteCheck.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_DECISION_NOTE', message: null };
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.automations.proposalReject({
      projectId: input.projectId,
      proposalId: input.proposalId,
      ...(noteCheck.value !== undefined ? { decisionNote: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export function removeTimesheetsFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  entryIds: readonly string[],
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  const removeSet = new Set(entryIds);
  return {
    ...snapshot,
    timesheets: snapshot.timesheets.filter((item) => !removeSet.has(item.id)),
  };
}

export function removeAutomationFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  proposalId: string,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    automations: snapshot.automations.filter((item) => item.id !== proposalId),
  };
}

export function removeExpenseFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  expenseId: string,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    expenses: snapshot.expenses.filter((item) => item.id !== expenseId),
  };
}

export function patchExpenseInSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  expenseId: string,
  patch: Partial<CachedManagerApprovalExpense>,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    expenses: snapshot.expenses.map((item) =>
      item.id === expenseId ? { ...item, ...patch } : item,
    ),
  };
}

export async function recordChangeOrderDecisionOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  changeOrderId: string;
  decision: 'approved' | 'declined';
  decisionNote?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectChangeOrderRecordDecisionApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: null, message: null };
  }
  const changeOrdersApi = input.client.projects.changeOrders;
  if (!changeOrdersApi) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const noteCheck = validateChangeOrderDecisionNote(input.decisionNote ?? '');
  if (!noteCheck.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_DECISION_NOTE', message: null };
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await changeOrdersApi.recordInternalDecision({
      projectId: input.projectId,
      changeOrderId: input.changeOrderId,
      decision: input.decision,
      approvedVia: 'internal',
      ...(noteCheck.value !== undefined ? { decisionNote: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function applyChangeOrderOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  projectId: string;
  changeOrderId: string;
  prompt: string;
  applyScheduleDelta?: boolean;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<StepUpManagerApprovalActionOutcome<ProjectChangeOrderApplyApiResult>> {
  if (input.isOffline) {
    return { ok: false, reason: 'error', kind: 'offline', code: null, message: null };
  }
  const changeOrdersApi = input.client.projects.changeOrders;
  if (!changeOrdersApi) {
    return {
      ok: false,
      reason: 'error',
      kind: 'module-disabled',
      code: 'MODULE_OFF',
      message: null,
    };
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const stepped = await input.stepUp.run(input.prompt, () =>
      changeOrdersApi.apply({
        projectId: input.projectId,
        changeOrderId: input.changeOrderId,
        ...(input.applyScheduleDelta !== undefined
          ? { applyScheduleDelta: input.applyScheduleDelta }
          : {}),
        idempotencyKey,
      }),
    );
    if (!stepped.ok) {
      return { ok: false, reason: stepped.reason, code: null, message: null };
    }
    return { ok: true, value: stepped.value };
  } catch (error) {
    const mapped = normalizeManagerApprovalsError(error, input.onKernelError);
    if (mapped.kind === 'mfa') {
      return {
        ok: false,
        reason: 'kernel-step-up',
        code: mapped.code,
        message: mapped.message,
      };
    }
    return {
      ok: false,
      reason: 'error',
      kind: mapped.kind,
      code: mapped.code,
      message: mapped.message,
    };
  }
}

export async function acceptWorkOrderOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  workOrderId: string;
  acceptedAmount?: string;
  decisionNote?: string;
  createFinancePayableProposal?: boolean;
  createVendorPartyIfMissing?: boolean;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectWorkOrderAcceptApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: null, message: null };
  }
  const workOrdersApi = input.client.projects.workOrders;
  if (!workOrdersApi) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const noteCheck = validateWorkOrderAcceptNote(input.decisionNote ?? '');
  if (!noteCheck.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_DECISION_NOTE', message: null };
  }
  const trimmedAcceptedAmount = input.acceptedAmount?.trim();
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await workOrdersApi.accept({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      ...(trimmedAcceptedAmount ? { acceptedAmount: trimmedAcceptedAmount } : {}),
      createFinancePayableProposal: input.createFinancePayableProposal ?? true,
      ...(input.createVendorPartyIfMissing !== undefined
        ? { createVendorPartyIfMissing: input.createVendorPartyIfMissing }
        : {}),
      ...(noteCheck.value !== undefined ? { decisionNote: noteCheck.value } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function requestWorkOrderRevisionOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  workOrderId: string;
  decisionNote: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectWorkOrderRequestRevisionApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: null, message: null };
  }
  const workOrdersApi = input.client.projects.workOrders;
  if (!workOrdersApi) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const noteCheck = validateWorkOrderRevisionNote(input.decisionNote);
  if (!noteCheck.ok) {
    return { ok: false, kind: 'generic', code: 'WORK_ORDER_REVISION_NOTE_REQUIRED', message: null };
  }
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await workOrdersApi.requestRevision({
      projectId: input.projectId,
      workOrderId: input.workOrderId,
      decisionNote: noteCheck.value,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function proposeCashAdvanceFinanceOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  exchangeRate?: string | null;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectCashAdvanceProposeAdvanceApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: null, message: null };
  }
  const cashAdvancesApi = input.client.projects.cashAdvances;
  if (!cashAdvancesApi) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const trimmedRate = input.exchangeRate?.trim();
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await cashAdvancesApi.proposeFinanceAdvance({
      projectId: input.projectId,
      advanceId: input.advanceId,
      ...(trimmedRate ? { exchangeRate: trimmedRate } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function proposeCashAdvanceSettlementOnServer(input: {
  client: Pick<ManagerApprovalsClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  advanceId: string;
  exchangeRate?: string | null;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<ManagerApprovalActionOutcome<ProjectCashAdvanceProposeSettlementApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: null, message: null };
  }
  const cashAdvancesApi = input.client.projects.cashAdvances;
  if (!cashAdvancesApi) {
    return { ok: false, kind: 'module-disabled', code: 'MODULE_OFF', message: null };
  }
  const trimmedRate = input.exchangeRate?.trim();
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await cashAdvancesApi.proposeFinanceSettlement({
      projectId: input.projectId,
      advanceId: input.advanceId,
      ...(trimmedRate ? { exchangeRate: trimmedRate } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeManagerApprovalsError(error, input.onKernelError);
  }
}

export async function approveCashAdvanceFinanceVoucherOnServer(input: {
  client: LudyClient;
  stepUp: StepUpGate;
  crypto: RandomBytesPort;
  proposalId: string;
  revision: number;
  prompt: string;
  note?: string;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}) {
  return approveInboxProposal(
    {
      client: input.client,
      stepUp: input.stepUp,
      crypto: input.crypto,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
    },
    {
      id: input.proposalId,
      revision: input.revision,
      prompt: input.prompt,
      note: input.note,
      idempotencyKey: input.idempotencyKey,
    },
  );
}

export async function rejectCashAdvanceFinanceVoucherOnServer(input: {
  client: LudyClient;
  proposalId: string;
  reason?: string;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}) {
  return rejectInboxProposal(
    {
      client: input.client,
      isOffline: input.isOffline,
      onKernelError: input.onKernelError,
    },
    {
      id: input.proposalId,
      reason: input.reason,
    },
  );
}

export function removeChangeOrderFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  changeOrderId: string,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    changeOrders: (snapshot.changeOrders ?? []).filter((item) => item.id !== changeOrderId),
  };
}

export function patchChangeOrderInSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  changeOrderId: string,
  patch: Partial<CachedManagerApprovalChangeOrder>,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    changeOrders: (snapshot.changeOrders ?? []).map((item) =>
      item.id === changeOrderId ? { ...item, ...patch } : item,
    ),
  };
}

export function removeWorkOrderFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  workOrderId: string,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    workOrders: (snapshot.workOrders ?? []).filter((item) => item.id !== workOrderId),
  };
}

export function removeCashAdvanceFromSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  advanceId: string,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    cashAdvances: (snapshot.cashAdvances ?? []).filter((item) => item.id !== advanceId),
  };
}

export function patchCashAdvanceInSnapshot(
  snapshot: CachedManagerApprovalsSnapshot | null,
  advanceId: string,
  patch: Partial<CachedManagerApprovalCashAdvance>,
): CachedManagerApprovalsSnapshot | null {
  if (!snapshot) return null;
  return {
    ...snapshot,
    cashAdvances: (snapshot.cashAdvances ?? []).map((item) =>
      item.id === advanceId ? { ...item, ...patch } : item,
    ),
  };
}
