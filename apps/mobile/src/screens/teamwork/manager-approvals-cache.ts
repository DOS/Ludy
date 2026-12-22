// SPDX-License-Identifier: AGPL-3.0-only
// Encrypted read-only offline cache for Mobile Manager Approvals Hub (issue #10833).
// Strictly scoped by (serverUrl, orgId, userId) + isManagerScoped === true, written atomically
// in Keychain-safe UTF-8 chunks (<= 1600 B/chunk) with monotonic epoch fencing, and wiped on
// org switch, sign-out, and Account Privacy wipe.

import type { KeyValue } from '../../auth/vault.ts';

const META_KEY = 'ludy.teamwork.managerApprovals.meta.v1';
const STAGE_KEY = 'ludy.teamwork.managerApprovals.stage.v1';
const VERIFIED_ORG_KEY = 'ludy.teamwork.managerApprovals.org.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.managerApprovals.v1.';

const CACHE_VERSION = 1;
const MAX_CHUNKS = 32;
export const MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES = 1600;
export const MAX_CACHED_APPROVAL_PROJECTS = 8;
export const MAX_CACHED_APPROVAL_TIMESHEETS = 120;
export const MAX_CACHED_APPROVAL_EXPENSES = 80;
export const MAX_CACHED_APPROVAL_AUTOMATIONS = 60;
export const MAX_CACHED_APPROVAL_CHANGE_ORDERS = 60;
export const MAX_CACHED_APPROVAL_WORK_ORDERS = 60;
export const MAX_CACHED_APPROVAL_CASH_ADVANCES = 60;

const MAX_TITLE_LEN = 240;
const MAX_NOTE_LEN = 500;
const MAX_SUMMARY_LEN = 320;
const MAX_FULL_PAYLOAD_LEN = 8000;
const DECIMAL_STRING_RE = /^-?\d+(?:\.\d+)?$/;

export type CachedExpenseEffectiveStatus =
  | 'none'
  | 'pending'
  | 'approved'
  | 'posted'
  | 'rejected'
  | 'expired'
  | 'failed'
  | 'unknown';

export interface CachedManagerApprovalProject {
  id: string;
  name: string;
  status: string;
  currency: string;
}

export interface CachedSubmittedTimeEntry {
  id: string;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  userId: string | null;
  userDisplayName: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMinutes: number;
  billable: boolean;
  hourlyRate: string | null;
  billableAmount: string | null;
  currency: string;
  note: string | null;
  submittedAt: string | null;
  canApprove: boolean;
}

export type CachedInboxApproveReason = 'ok' | 'not_pending' | 'not_eligible' | 'four_eyes';

export interface CachedExpensePendingInboxProposal {
  id: string;
  revision: number;
  title: string;
  total: string | null;
  status: string;
  canApprove: boolean | null;
  approveReason: CachedInboxApproveReason | null;
  canReject: boolean | null;
}

export interface CachedManagerApprovalExpense {
  id: string;
  projectId: string;
  projectName: string;
  category: string;
  title: string;
  vendorName: string | null;
  incurredOn: string;
  amount: string;
  currency: string;
  billable: boolean;
  voucherHandoffStatus: 'none' | 'proposed';
  financeVoucherProposalId: string | null;
  effectiveVoucherStatus: CachedExpenseEffectiveStatus;
  proposalStatus: string | null;
  proposalDecisionNote: string | null;
  canResetProposal: boolean;
  financeEnabled: boolean;
  pendingInboxProposal: CachedExpensePendingInboxProposal | null;
  note: string | null;
  createdByDisplayName: string | null;
}

export interface CachedAutomationProposal {
  id: string;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskKey: string | null;
  taskTitle: string | null;
  ruleName: string | null;
  actionType: string;
  title: string | null;
  reason: string | null;
  payloadSummary: string;
  payloadFullText: string | null;
  payloadTruncated: boolean;
  tainted: true;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string | null;
}

export type CachedChangeOrderPendingStatus = 'draft' | 'sent' | 'approved';
export type CachedChangeOrderApprovedVia = 'portal' | 'esign' | 'internal';

export interface CachedManagerApprovalChangeOrder {
  id: string;
  projectId: string;
  projectName: string;
  code: string;
  seqNo: number;
  title: string;
  description: string | null;
  amountDelta: string | null;
  currency: string;
  hoursDeltaMinutes: number;
  scheduleDeltaDays: number;
  status: CachedChangeOrderPendingStatus;
  approvedVia: CachedChangeOrderApprovedVia | null;
  esignEnvelopeId: string | null;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  tainted: boolean;
  createdAt: string;
  updatedAt: string;
}

export type CachedWorkOrderVendorKind = 'person' | 'company';
export type CachedWorkOrderVatRate = 'KCT' | '0%' | '5%' | '8%' | '10%';

export interface CachedManagerApprovalWorkOrder {
  id: string;
  projectId: string;
  projectName: string;
  vendorName: string;
  vendorKind: CachedWorkOrderVendorKind;
  vendorPartyId: string | null;
  title: string;
  agreedAmount: string;
  latestClaimedAmount: string | null;
  currency: string;
  vatRate: CachedWorkOrderVatRate;
  dueOn: string | null;
  status: 'submitted';
  latestRoundNo: number;
  pitReminderRequired: boolean;
  financeEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type CachedCashAdvanceFinanceStage =
  | 'unbridged'
  | 'advance_pending'
  | 'advance_rejected'
  | 'settlement_ready'
  | 'settlement_pending'
  | 'settlement_rejected';

export type CachedCashAdvanceStatus = 'open' | 'partially_settled' | 'settled';

export interface CachedManagerApprovalCashAdvance {
  id: string;
  projectId: string;
  projectName: string;
  recipientPartyId: string | null;
  recipientName: string;
  purpose: string;
  advanceDate: string;
  dueDate: string | null;
  amount: string;
  settledExpenseAmount: string;
  returnedCashAmount: string;
  overspendReimbursedAmount: string;
  openRemainingAmount: string;
  currency: string;
  status: CachedCashAdvanceStatus;
  isOverdue: boolean;
  financeStage: CachedCashAdvanceFinanceStage;
  financeEnabled: boolean;
  financeAdvanceId: string | null;
  financeAdvanceStatus: string | null;
  financeAdvanceCurrency: string | null;
  financeAdvanceProposalId: string | null;
  financeAdvanceProposalStatus: string | null;
  financeAdvanceDecisionNote: string | null;
  unbridgedReceiptCount: number;
  unbridgedCashReturnCount: number;
  pendingSettlementProposalId: string | null;
  pendingInboxProposal: CachedExpensePendingInboxProposal | null;
  note: string | null;
  updatedAt: string;
}

export interface CachedManagerApprovalsSnapshot {
  v: 1;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  isManagerScoped: true;
  savedAt: number;
  financeEnabled: boolean;
  orgBaseCurrency: string | null;
  projects: CachedManagerApprovalProject[];
  truncated: boolean;
  timesheetsTruncated: boolean;
  expensesTruncated: boolean;
  changeOrdersTruncated: boolean;
  workOrdersTruncated: boolean;
  cashAdvancesTruncated: boolean;
  totalManageableProjects: number;
  partialFailureCount: number;
  timesheets: CachedSubmittedTimeEntry[];
  expenses: CachedManagerApprovalExpense[];
  automations: CachedAutomationProposal[];
  changeOrders: CachedManagerApprovalChangeOrder[];
  workOrders: CachedManagerApprovalWorkOrder[];
  cashAdvances: CachedManagerApprovalCashAdvance[];
}

export type SaveManagerApprovalsSnapshotInput = Omit<
  CachedManagerApprovalsSnapshot,
  | 'v'
  | 'orgBaseCurrency'
  | 'changeOrdersTruncated'
  | 'workOrdersTruncated'
  | 'cashAdvancesTruncated'
  | 'changeOrders'
  | 'workOrders'
  | 'cashAdvances'
> &
  Partial<
    Pick<
      CachedManagerApprovalsSnapshot,
      | 'orgBaseCurrency'
      | 'changeOrdersTruncated'
      | 'workOrdersTruncated'
      | 'cashAdvancesTruncated'
      | 'changeOrders'
      | 'workOrders'
      | 'cashAdvances'
    >
  >;

export interface ManagerApprovalsCacheScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface TeamworkManagerApprovalsCache {
  epoch(): number;
  load(scope: ManagerApprovalsCacheScope): Promise<CachedManagerApprovalsSnapshot | null>;
  loadByVerifiedSlug(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedManagerApprovalsSnapshot | null>;
  save(
    snapshot: SaveManagerApprovalsSnapshotInput,
    options?: { expectedEpoch?: number },
  ): Promise<boolean>;
  clearScope(scope: ManagerApprovalsCacheScope): Promise<void>;
  clear(): Promise<void>;
}

interface CacheMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  isManagerScoped: boolean;
  savedAt: number;
  chunks: number;
}

interface CacheStage {
  v: number;
  gen: number;
  chunks: number;
}

interface VerifiedOrgRecord {
  v: number;
  serverUrl: string;
  orgSlug: string;
  orgId: string;
  userId: string;
  savedAt: number;
}

const encoder = new TextEncoder();

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isDecimalString(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL_STRING_RE.test(value.trim());
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const disallowed =
      code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
    out += disallowed ? ' ' : value[i];
  }
  return out;
}

function truncateText(value: string | null | undefined, max: number): string {
  if (!value) return '';
  const cleaned = stripControlChars(value).trim();
  if (cleaned.length <= max) return cleaned;
  return `${cleaned.slice(0, Math.max(1, max - 3))}...`;
}

function sanitizeNullableText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = truncateText(value, max);
  return cleaned.length > 0 ? cleaned : null;
}

function isValidEffectiveStatus(value: unknown): value is CachedExpenseEffectiveStatus {
  return (
    value === 'none' ||
    value === 'pending' ||
    value === 'approved' ||
    value === 'posted' ||
    value === 'rejected' ||
    value === 'expired' ||
    value === 'failed' ||
    value === 'unknown'
  );
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75));
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function sanitizeProject(raw: unknown): CachedManagerApprovalProject | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.id) || !isNonEmptyString(item.name)) return null;
  return {
    id: item.id.trim(),
    name: truncateText(item.name, MAX_TITLE_LEN),
    status: isNonEmptyString(item.status) ? item.status.trim() : 'active',
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
  };
}

function sanitizeTimesheet(raw: unknown): CachedSubmittedTimeEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.startedAt)
  ) {
    return null;
  }
  const durationMinutes =
    typeof item.durationMinutes === 'number' && Number.isFinite(item.durationMinutes) && item.durationMinutes > 0
      ? Math.trunc(item.durationMinutes)
      : 0;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    taskId: isNonEmptyString(item.taskId) ? item.taskId.trim() : null,
    taskTitle: sanitizeNullableText(item.taskTitle, MAX_TITLE_LEN),
    userId: isNonEmptyString(item.userId) ? item.userId.trim() : null,
    userDisplayName: sanitizeNullableText(item.userDisplayName, MAX_TITLE_LEN),
    startedAt: item.startedAt.trim(),
    endedAt: isNonEmptyString(item.endedAt) ? item.endedAt.trim() : null,
    durationMinutes,
    billable: item.billable === true,
    hourlyRate: isDecimalString(item.hourlyRate) ? item.hourlyRate.trim() : null,
    billableAmount: isDecimalString(item.billableAmount) ? item.billableAmount.trim() : null,
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
    note: sanitizeNullableText(item.note, MAX_NOTE_LEN),
    submittedAt: isNonEmptyString(item.submittedAt) ? item.submittedAt.trim() : null,
    canApprove: item.canApprove !== false,
  };
}

function isValidApproveReason(value: unknown): value is CachedInboxApproveReason {
  return (
    value === 'ok' ||
    value === 'not_pending' ||
    value === 'not_eligible' ||
    value === 'four_eyes'
  );
}

function sanitizePendingInboxProposal(raw: unknown): CachedExpensePendingInboxProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (!isNonEmptyString(item.id)) return null;
  if (typeof item.revision !== 'number' || !Number.isInteger(item.revision) || item.revision <= 0) {
    return null;
  }
  return {
    id: item.id.trim(),
    revision: item.revision,
    title: truncateText(typeof item.title === 'string' ? item.title : '', MAX_TITLE_LEN),
    total: isDecimalString(item.total) ? item.total.trim() : null,
    status: isNonEmptyString(item.status) ? item.status.trim() : 'pending',
    canApprove: typeof item.canApprove === 'boolean' ? item.canApprove : null,
    approveReason: isValidApproveReason(item.approveReason) ? item.approveReason : null,
    canReject: typeof item.canReject === 'boolean' ? item.canReject : null,
  };
}

function sanitizeExpense(raw: unknown): CachedManagerApprovalExpense | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.title) ||
    !isNonEmptyString(item.incurredOn) ||
    !isDecimalString(item.amount)
  ) {
    return null;
  }
  const handoff = item.voucherHandoffStatus;
  if (handoff !== 'none' && handoff !== 'proposed') return null;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    category: isNonEmptyString(item.category) ? item.category.trim() : 'other',
    title: truncateText(item.title, MAX_TITLE_LEN),
    vendorName: sanitizeNullableText(item.vendorName, MAX_TITLE_LEN),
    incurredOn: item.incurredOn.trim(),
    amount: item.amount.trim(),
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
    billable: item.billable === true,
    voucherHandoffStatus: handoff,
    financeVoucherProposalId: isNonEmptyString(item.financeVoucherProposalId)
      ? item.financeVoucherProposalId.trim()
      : null,
    effectiveVoucherStatus: isValidEffectiveStatus(item.effectiveVoucherStatus)
      ? item.effectiveVoucherStatus
      : handoff === 'none'
        ? 'none'
        : 'pending',
    proposalStatus: sanitizeNullableText(item.proposalStatus, 60),
    proposalDecisionNote: sanitizeNullableText(item.proposalDecisionNote, MAX_NOTE_LEN),
    canResetProposal: item.canResetProposal === true,
    financeEnabled: item.financeEnabled !== false,
    pendingInboxProposal: sanitizePendingInboxProposal(item.pendingInboxProposal),
    note: sanitizeNullableText(item.note, MAX_NOTE_LEN),
    createdByDisplayName: sanitizeNullableText(item.createdByDisplayName, MAX_TITLE_LEN),
  };
}

function sanitizeAutomation(raw: unknown): CachedAutomationProposal | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.actionType) ||
    !isNonEmptyString(item.createdAt)
  ) {
    return null;
  }
  const rawFullText = typeof item.payloadFullText === 'string' ? stripControlChars(item.payloadFullText).trim() : '';
  const fullTextClipped = rawFullText.length > MAX_FULL_PAYLOAD_LEN;
  const payloadFullText =
    rawFullText.length === 0
      ? null
      : fullTextClipped
        ? `${rawFullText.slice(0, MAX_FULL_PAYLOAD_LEN - 3)}...`
        : rawFullText;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    taskId: isNonEmptyString(item.taskId) ? item.taskId.trim() : null,
    taskKey: sanitizeNullableText(item.taskKey, 40),
    taskTitle: sanitizeNullableText(item.taskTitle, MAX_TITLE_LEN),
    ruleName: sanitizeNullableText(item.ruleName, MAX_TITLE_LEN),
    actionType: item.actionType.trim(),
    title: sanitizeNullableText(item.title, MAX_TITLE_LEN),
    reason: sanitizeNullableText(item.reason, MAX_NOTE_LEN),
    payloadSummary: truncateText(
      typeof item.payloadSummary === 'string' ? item.payloadSummary : '',
      MAX_SUMMARY_LEN,
    ),
    payloadFullText,
    payloadTruncated: item.payloadTruncated === true || fullTextClipped,
    tainted: true,
    expiresAt: isNonEmptyString(item.expiresAt) ? item.expiresAt.trim() : null,
    createdAt: item.createdAt.trim(),
    updatedAt: isNonEmptyString(item.updatedAt) ? item.updatedAt.trim() : null,
  };
}

function isValidChangeOrderStatus(value: unknown): value is CachedChangeOrderPendingStatus {
  return value === 'draft' || value === 'sent' || value === 'approved';
}

function isValidChangeOrderApprovedVia(value: unknown): value is CachedChangeOrderApprovedVia {
  return value === 'portal' || value === 'esign' || value === 'internal';
}

function sanitizeChangeOrder(raw: unknown): CachedManagerApprovalChangeOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.code) ||
    !isNonEmptyString(item.title) ||
    !isValidChangeOrderStatus(item.status) ||
    !isNonEmptyString(item.createdAt) ||
    !isNonEmptyString(item.updatedAt)
  ) {
    return null;
  }
  const seqNo =
    typeof item.seqNo === 'number' && Number.isInteger(item.seqNo) && item.seqNo >= 1
      ? item.seqNo
      : 1;
  const hoursDeltaMinutes =
    typeof item.hoursDeltaMinutes === 'number' && Number.isFinite(item.hoursDeltaMinutes)
      ? Math.trunc(item.hoursDeltaMinutes)
      : 0;
  const scheduleDeltaDays =
    typeof item.scheduleDeltaDays === 'number' && Number.isFinite(item.scheduleDeltaDays)
      ? Math.trunc(item.scheduleDeltaDays)
      : 0;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    code: truncateText(item.code, 32),
    seqNo,
    title: truncateText(item.title, MAX_TITLE_LEN),
    description: sanitizeNullableText(item.description, MAX_NOTE_LEN),
    amountDelta: isDecimalString(item.amountDelta) ? item.amountDelta.trim() : null,
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
    hoursDeltaMinutes,
    scheduleDeltaDays,
    status: item.status,
    approvedVia: isValidChangeOrderApprovedVia(item.approvedVia) ? item.approvedVia : null,
    esignEnvelopeId: isNonEmptyString(item.esignEnvelopeId) ? item.esignEnvelopeId.trim() : null,
    decisionNote: sanitizeNullableText(item.decisionNote, MAX_NOTE_LEN),
    decidedByName: sanitizeNullableText(item.decidedByName, MAX_TITLE_LEN),
    decidedAt: isNonEmptyString(item.decidedAt) ? item.decidedAt.trim() : null,
    tainted: item.tainted === true,
    createdAt: item.createdAt.trim(),
    updatedAt: item.updatedAt.trim(),
  };
}

function isValidWorkOrderVendorKind(value: unknown): value is CachedWorkOrderVendorKind {
  return value === 'person' || value === 'company';
}

function isValidWorkOrderVatRate(value: unknown): value is CachedWorkOrderVatRate {
  return (
    value === 'KCT' || value === '0%' || value === '5%' || value === '8%' || value === '10%'
  );
}

function sanitizeWorkOrder(raw: unknown): CachedManagerApprovalWorkOrder | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.vendorName) ||
    !isNonEmptyString(item.title) ||
    !isDecimalString(item.agreedAmount) ||
    item.status !== 'submitted' ||
    !isNonEmptyString(item.createdAt) ||
    !isNonEmptyString(item.updatedAt)
  ) {
    return null;
  }
  const latestRoundNo =
    typeof item.latestRoundNo === 'number' &&
    Number.isInteger(item.latestRoundNo) &&
    item.latestRoundNo >= 0
      ? item.latestRoundNo
      : 0;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    vendorName: truncateText(item.vendorName, MAX_TITLE_LEN),
    vendorKind: isValidWorkOrderVendorKind(item.vendorKind) ? item.vendorKind : 'person',
    vendorPartyId: isNonEmptyString(item.vendorPartyId) ? item.vendorPartyId.trim() : null,
    title: truncateText(item.title, MAX_TITLE_LEN),
    agreedAmount: item.agreedAmount.trim(),
    latestClaimedAmount: isDecimalString(item.latestClaimedAmount)
      ? item.latestClaimedAmount.trim()
      : null,
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
    vatRate: isValidWorkOrderVatRate(item.vatRate) ? item.vatRate : 'KCT',
    dueOn: isNonEmptyString(item.dueOn) ? item.dueOn.trim() : null,
    status: 'submitted',
    latestRoundNo,
    pitReminderRequired: item.pitReminderRequired === true,
    financeEnabled: item.financeEnabled !== false,
    createdAt: item.createdAt.trim(),
    updatedAt: item.updatedAt.trim(),
  };
}

function isValidCashAdvanceStage(value: unknown): value is CachedCashAdvanceFinanceStage {
  return (
    value === 'unbridged' ||
    value === 'advance_pending' ||
    value === 'advance_rejected' ||
    value === 'settlement_ready' ||
    value === 'settlement_pending' ||
    value === 'settlement_rejected'
  );
}

function isValidCashAdvanceStatus(value: unknown): value is CachedCashAdvanceStatus {
  return value === 'open' || value === 'partially_settled' || value === 'settled';
}

function sanitizeCashAdvance(raw: unknown): CachedManagerApprovalCashAdvance | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.projectName) ||
    !isNonEmptyString(item.recipientName) ||
    !isNonEmptyString(item.purpose) ||
    !isNonEmptyString(item.advanceDate) ||
    !isDecimalString(item.amount) ||
    !isValidCashAdvanceStatus(item.status) ||
    !isValidCashAdvanceStage(item.financeStage) ||
    !isNonEmptyString(item.updatedAt)
  ) {
    return null;
  }
  const unbridgedReceiptCount =
    typeof item.unbridgedReceiptCount === 'number' &&
    Number.isInteger(item.unbridgedReceiptCount) &&
    item.unbridgedReceiptCount >= 0
      ? item.unbridgedReceiptCount
      : 0;
  const unbridgedCashReturnCount =
    typeof item.unbridgedCashReturnCount === 'number' &&
    Number.isInteger(item.unbridgedCashReturnCount) &&
    item.unbridgedCashReturnCount >= 0
      ? item.unbridgedCashReturnCount
      : 0;
  return {
    id: item.id.trim(),
    projectId: item.projectId.trim(),
    projectName: truncateText(item.projectName, MAX_TITLE_LEN),
    recipientPartyId: isNonEmptyString(item.recipientPartyId)
      ? item.recipientPartyId.trim()
      : null,
    recipientName: truncateText(item.recipientName, MAX_TITLE_LEN),
    purpose: truncateText(item.purpose, MAX_TITLE_LEN),
    advanceDate: item.advanceDate.trim(),
    dueDate: isNonEmptyString(item.dueDate) ? item.dueDate.trim() : null,
    amount: item.amount.trim(),
    settledExpenseAmount: isDecimalString(item.settledExpenseAmount)
      ? item.settledExpenseAmount.trim()
      : '0',
    returnedCashAmount: isDecimalString(item.returnedCashAmount)
      ? item.returnedCashAmount.trim()
      : '0',
    overspendReimbursedAmount: isDecimalString(item.overspendReimbursedAmount)
      ? item.overspendReimbursedAmount.trim()
      : '0',
    openRemainingAmount: isDecimalString(item.openRemainingAmount)
      ? item.openRemainingAmount.trim()
      : item.amount.trim(),
    currency: isNonEmptyString(item.currency) ? item.currency.trim().toUpperCase() : 'VND',
    status: item.status,
    isOverdue: item.isOverdue === true,
    financeStage: item.financeStage,
    financeEnabled: item.financeEnabled !== false,
    financeAdvanceId: isNonEmptyString(item.financeAdvanceId) ? item.financeAdvanceId.trim() : null,
    financeAdvanceStatus: sanitizeNullableText(item.financeAdvanceStatus, 60),
    financeAdvanceCurrency: isNonEmptyString(item.financeAdvanceCurrency)
      ? item.financeAdvanceCurrency.trim().toUpperCase()
      : null,
    financeAdvanceProposalId: isNonEmptyString(item.financeAdvanceProposalId)
      ? item.financeAdvanceProposalId.trim()
      : null,
    financeAdvanceProposalStatus: sanitizeNullableText(item.financeAdvanceProposalStatus, 60),
    financeAdvanceDecisionNote: sanitizeNullableText(item.financeAdvanceDecisionNote, MAX_NOTE_LEN),
    unbridgedReceiptCount,
    unbridgedCashReturnCount,
    pendingSettlementProposalId: isNonEmptyString(item.pendingSettlementProposalId)
      ? item.pendingSettlementProposalId.trim()
      : null,
    pendingInboxProposal: sanitizePendingInboxProposal(item.pendingInboxProposal),
    note: sanitizeNullableText(item.note, MAX_NOTE_LEN),
    updatedAt: item.updatedAt.trim(),
  };
}

export function sanitizeManagerApprovalsSnapshot(
  raw: unknown,
): CachedManagerApprovalsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.isManagerScoped !== true) return null;
  if (
    !isNonEmptyString(obj.serverUrl) ||
    !isNonEmptyString(obj.orgId) ||
    !isNonEmptyString(obj.orgSlug) ||
    !isNonEmptyString(obj.userId)
  ) {
    return null;
  }
  if (typeof obj.savedAt !== 'number' || !Number.isFinite(obj.savedAt) || obj.savedAt <= 0) {
    return null;
  }

  const projects = Array.isArray(obj.projects)
    ? obj.projects
        .map(sanitizeProject)
        .filter((p): p is CachedManagerApprovalProject => p !== null)
        .slice(0, MAX_CACHED_APPROVAL_PROJECTS)
    : [];
  const timesheets = Array.isArray(obj.timesheets)
    ? obj.timesheets
        .map(sanitizeTimesheet)
        .filter((t): t is CachedSubmittedTimeEntry => t !== null)
        .slice(0, MAX_CACHED_APPROVAL_TIMESHEETS)
    : [];
  const expenses = Array.isArray(obj.expenses)
    ? obj.expenses
        .map(sanitizeExpense)
        .filter((e): e is CachedManagerApprovalExpense => e !== null)
        .slice(0, MAX_CACHED_APPROVAL_EXPENSES)
    : [];
  const automations = Array.isArray(obj.automations)
    ? obj.automations
        .map(sanitizeAutomation)
        .filter((a): a is CachedAutomationProposal => a !== null)
        .slice(0, MAX_CACHED_APPROVAL_AUTOMATIONS)
    : [];
  const validChangeOrders = Array.isArray(obj.changeOrders)
    ? obj.changeOrders
        .map(sanitizeChangeOrder)
        .filter((co): co is CachedManagerApprovalChangeOrder => co !== null)
    : [];
  const changeOrders = validChangeOrders.slice(0, MAX_CACHED_APPROVAL_CHANGE_ORDERS);
  const validWorkOrders = Array.isArray(obj.workOrders)
    ? obj.workOrders
        .map(sanitizeWorkOrder)
        .filter((wo): wo is CachedManagerApprovalWorkOrder => wo !== null)
    : [];
  const workOrders = validWorkOrders.slice(0, MAX_CACHED_APPROVAL_WORK_ORDERS);
  const validCashAdvances = Array.isArray(obj.cashAdvances)
    ? obj.cashAdvances
        .map(sanitizeCashAdvance)
        .filter((ca): ca is CachedManagerApprovalCashAdvance => ca !== null)
    : [];
  const cashAdvances = validCashAdvances.slice(0, MAX_CACHED_APPROVAL_CASH_ADVANCES);

  return {
    v: 1,
    serverUrl: obj.serverUrl.trim(),
    orgId: obj.orgId.trim(),
    orgSlug: obj.orgSlug.trim(),
    userId: obj.userId.trim(),
    isManagerScoped: true,
    savedAt: obj.savedAt,
    financeEnabled: obj.financeEnabled !== false,
    orgBaseCurrency: isNonEmptyString(obj.orgBaseCurrency)
      ? obj.orgBaseCurrency.trim().toUpperCase()
      : null,
    projects,
    truncated: obj.truncated === true,
    timesheetsTruncated: obj.timesheetsTruncated === true,
    expensesTruncated: obj.expensesTruncated === true,
    changeOrdersTruncated:
      obj.changeOrdersTruncated === true ||
      validChangeOrders.length > MAX_CACHED_APPROVAL_CHANGE_ORDERS,
    workOrdersTruncated:
      obj.workOrdersTruncated === true || validWorkOrders.length > MAX_CACHED_APPROVAL_WORK_ORDERS,
    cashAdvancesTruncated:
      obj.cashAdvancesTruncated === true ||
      validCashAdvances.length > MAX_CACHED_APPROVAL_CASH_ADVANCES,
    totalManageableProjects:
      typeof obj.totalManageableProjects === 'number' &&
      Number.isFinite(obj.totalManageableProjects) &&
      obj.totalManageableProjects >= projects.length
        ? Math.trunc(obj.totalManageableProjects)
        : projects.length,
    partialFailureCount:
      typeof obj.partialFailureCount === 'number' &&
      Number.isFinite(obj.partialFailureCount) &&
      obj.partialFailureCount > 0
        ? Math.trunc(obj.partialFailureCount)
        : 0,
    timesheets,
    expenses,
    automations,
    changeOrders,
    workOrders,
    cashAdvances,
  };
}

function parseMeta(raw: string | null): CacheMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.v !== CACHE_VERSION ||
      typeof parsed.gen !== 'number' ||
      !Number.isInteger(parsed.gen) ||
      parsed.gen < 1 ||
      !isNonEmptyString(parsed.serverUrl) ||
      !isNonEmptyString(parsed.orgId) ||
      !isNonEmptyString(parsed.orgSlug) ||
      !isNonEmptyString(parsed.userId) ||
      parsed.isManagerScoped !== true ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt) ||
      typeof parsed.chunks !== 'number' ||
      !Number.isInteger(parsed.chunks) ||
      parsed.chunks < 1 ||
      parsed.chunks > MAX_CHUNKS
    ) {
      return null;
    }
    return {
      v: CACHE_VERSION,
      gen: parsed.gen,
      serverUrl: parsed.serverUrl,
      orgId: parsed.orgId,
      orgSlug: parsed.orgSlug,
      userId: parsed.userId,
      isManagerScoped: true,
      savedAt: parsed.savedAt,
      chunks: parsed.chunks,
    };
  } catch {
    return null;
  }
}

function parseStage(raw: string | null): CacheStage | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.v !== CACHE_VERSION ||
      typeof parsed.gen !== 'number' ||
      !Number.isInteger(parsed.gen) ||
      parsed.gen < 1 ||
      typeof parsed.chunks !== 'number' ||
      !Number.isInteger(parsed.chunks) ||
      parsed.chunks < 1 ||
      parsed.chunks > MAX_CHUNKS
    ) {
      return null;
    }
    return { v: CACHE_VERSION, gen: parsed.gen, chunks: parsed.chunks };
  } catch {
    return null;
  }
}

function parseVerifiedOrg(raw: string | null): VerifiedOrgRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.v !== CACHE_VERSION ||
      !isNonEmptyString(parsed.serverUrl) ||
      !isNonEmptyString(parsed.orgSlug) ||
      !isNonEmptyString(parsed.orgId) ||
      !isNonEmptyString(parsed.userId) ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt)
    ) {
      return null;
    }
    return {
      v: CACHE_VERSION,
      serverUrl: parsed.serverUrl,
      orgSlug: parsed.orgSlug,
      orgId: parsed.orgId,
      userId: parsed.userId,
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

function fitToChunkBudget(
  snapshot: CachedManagerApprovalsSnapshot,
): { snapshot: CachedManagerApprovalsSnapshot; chunks: string[] } {
  let candidate: CachedManagerApprovalsSnapshot = { ...snapshot };
  let chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES);
  if (chunks.length <= MAX_CHUNKS) {
    return { snapshot: candidate, chunks };
  }

  // Trim lists progressively while keeping the highest-priority pending items visible.
  let maxTimesheets = candidate.timesheets.length;
  let maxExpenses = candidate.expenses.length;
  let maxAutomations = candidate.automations.length;
  let maxChangeOrders = candidate.changeOrders.length;
  let maxWorkOrders = candidate.workOrders.length;
  let maxCashAdvances = candidate.cashAdvances.length;
  const originalTimesheetCount = candidate.timesheets.length;
  const originalExpenseCount = candidate.expenses.length;
  const originalChangeOrderCount = candidate.changeOrders.length;
  const originalWorkOrderCount = candidate.workOrders.length;
  const originalCashAdvanceCount = candidate.cashAdvances.length;
  while (
    chunks.length > MAX_CHUNKS &&
    (maxTimesheets > 5 ||
      maxExpenses > 5 ||
      maxAutomations > 5 ||
      maxChangeOrders > 5 ||
      maxWorkOrders > 5 ||
      maxCashAdvances > 5)
  ) {
    maxTimesheets = Math.max(5, Math.floor(maxTimesheets * 0.7));
    maxExpenses = Math.max(5, Math.floor(maxExpenses * 0.7));
    maxAutomations = Math.max(5, Math.floor(maxAutomations * 0.7));
    maxChangeOrders = Math.max(5, Math.floor(maxChangeOrders * 0.7));
    maxWorkOrders = Math.max(5, Math.floor(maxWorkOrders * 0.7));
    maxCashAdvances = Math.max(5, Math.floor(maxCashAdvances * 0.7));
    candidate = {
      ...candidate,
      timesheetsTruncated: candidate.timesheetsTruncated || maxTimesheets < originalTimesheetCount,
      expensesTruncated: candidate.expensesTruncated || maxExpenses < originalExpenseCount,
      changeOrdersTruncated:
        candidate.changeOrdersTruncated || maxChangeOrders < originalChangeOrderCount,
      workOrdersTruncated: candidate.workOrdersTruncated || maxWorkOrders < originalWorkOrderCount,
      cashAdvancesTruncated:
        candidate.cashAdvancesTruncated || maxCashAdvances < originalCashAdvanceCount,
      timesheets: candidate.timesheets.slice(0, maxTimesheets),
      expenses: candidate.expenses.slice(0, maxExpenses),
      automations: candidate.automations.slice(0, maxAutomations).map((a) =>
        a.payloadFullText && a.payloadFullText.length > 600
          ? { ...a, payloadFullText: null, payloadTruncated: true }
          : a,
      ),
      changeOrders: candidate.changeOrders.slice(0, maxChangeOrders),
      workOrders: candidate.workOrders.slice(0, maxWorkOrders),
      cashAdvances: candidate.cashAdvances.slice(0, maxCashAdvances),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES);
  }

  if (chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      timesheetsTruncated: candidate.timesheetsTruncated || originalTimesheetCount > 5,
      expensesTruncated: candidate.expensesTruncated || originalExpenseCount > 5,
      changeOrdersTruncated: candidate.changeOrdersTruncated || originalChangeOrderCount > 5,
      workOrdersTruncated: candidate.workOrdersTruncated || originalWorkOrderCount > 5,
      cashAdvancesTruncated: candidate.cashAdvancesTruncated || originalCashAdvanceCount > 5,
      timesheets: candidate.timesheets.slice(0, 5).map((t) => ({ ...t, note: null })),
      expenses: candidate.expenses.slice(0, 5).map((e) => ({ ...e, note: null, proposalDecisionNote: null })),
      automations: candidate.automations.slice(0, 5).map((a) => ({
        ...a,
        reason: null,
        payloadSummary: '',
        payloadFullText: null,
        payloadTruncated: a.payloadTruncated || a.payloadFullText !== null || a.payloadSummary.length > 0,
      })),
      changeOrders: candidate.changeOrders
        .slice(0, 5)
        .map((co) => ({ ...co, description: null, decisionNote: null })),
      workOrders: candidate.workOrders.slice(0, 5),
      cashAdvances: candidate.cashAdvances
        .slice(0, 5)
        .map((ca) => ({ ...ca, note: null, financeAdvanceDecisionNote: null })),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES);
  }

  if (chunks.length > MAX_CHUNKS) {
    candidate = {
      ...candidate,
      timesheetsTruncated: candidate.timesheetsTruncated || originalTimesheetCount > 3,
      expensesTruncated: candidate.expensesTruncated || originalExpenseCount > 3,
      changeOrdersTruncated: candidate.changeOrdersTruncated || originalChangeOrderCount > 3,
      workOrdersTruncated: candidate.workOrdersTruncated || originalWorkOrderCount > 3,
      cashAdvancesTruncated: candidate.cashAdvancesTruncated || originalCashAdvanceCount > 3,
      timesheets: candidate.timesheets.slice(0, 3),
      expenses: candidate.expenses.slice(0, 3),
      automations: candidate.automations.slice(0, 3),
      changeOrders: candidate.changeOrders.slice(0, 3),
      workOrders: candidate.workOrders.slice(0, 3),
      cashAdvances: candidate.cashAdvances.slice(0, 3),
    };
    chunks = splitUtf8Chunks(JSON.stringify(candidate), MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES);
  }

  return { snapshot: candidate, chunks };
}

export function createTeamworkManagerApprovalsCache(
  store: KeyValue,
): TeamworkManagerApprovalsCache {
  let epochValue = 1;
  let writeChain: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function deleteGenerationChunks(gen: number, count: number): Promise<void> {
    const safeCount = Math.min(MAX_CHUNKS, Math.max(0, count));
    for (let i = 0; i < safeCount; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function readCommittedPayload(meta: CacheMeta): Promise<CachedManagerApprovalsSnapshot | null> {
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) return null;
      parts.push(part);
    }
    try {
      const parsed = JSON.parse(parts.join('')) as unknown;
      const sanitized = sanitizeManagerApprovalsSnapshot(parsed);
      if (!sanitized) return null;
      if (
        sanitized.serverUrl !== meta.serverUrl ||
        sanitized.orgId !== meta.orgId ||
        sanitized.userId !== meta.userId ||
        sanitized.isManagerScoped !== true
      ) {
        return null;
      }
      return sanitized;
    } catch {
      return null;
    }
  }

  async function loadInternal(
    scope: ManagerApprovalsCacheScope,
  ): Promise<CachedManagerApprovalsSnapshot | null> {
    if (!isNonEmptyString(scope.serverUrl) || !isNonEmptyString(scope.orgId) || !isNonEmptyString(scope.userId)) {
      return null;
    }
    const meta = parseMeta(await store.get(META_KEY));
    if (!meta) return null;
    if (
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim() ||
      meta.isManagerScoped !== true
    ) {
      return null;
    }
    return readCommittedPayload(meta);
  }

  async function loadByVerifiedSlugInternal(
    serverUrl: string,
    orgSlug: string,
    userId: string | null,
  ): Promise<CachedManagerApprovalsSnapshot | null> {
    if (!isNonEmptyString(serverUrl) || !isNonEmptyString(orgSlug) || !isNonEmptyString(userId)) {
      return null;
    }
    const verified = parseVerifiedOrg(await store.get(VERIFIED_ORG_KEY));
    if (!verified) return null;
    if (
      verified.serverUrl !== serverUrl.trim() ||
      verified.orgSlug.toLowerCase() !== orgSlug.trim().toLowerCase() ||
      verified.userId !== userId.trim()
    ) {
      return null;
    }
    return loadInternal({
      serverUrl: verified.serverUrl,
      orgId: verified.orgId,
      userId: verified.userId,
    });
  }

  async function clearInternal(): Promise<void> {
    const meta = parseMeta(await store.get(META_KEY));
    const stage = parseStage(await store.get(STAGE_KEY));
    await store.remove(META_KEY);
    await store.remove(STAGE_KEY);
    await store.remove(VERIFIED_ORG_KEY);
    if (meta) {
      await deleteGenerationChunks(meta.gen, meta.chunks);
    }
    if (stage && (!meta || stage.gen !== meta.gen)) {
      await deleteGenerationChunks(stage.gen, stage.chunks);
    }
  }

  return {
    epoch(): number {
      return epochValue;
    },

    async load(scope: ManagerApprovalsCacheScope): Promise<CachedManagerApprovalsSnapshot | null> {
      await writeChain;
      return loadInternal(scope);
    },

    async loadByVerifiedSlug(
      serverUrl: string,
      orgSlug: string,
      userId: string | null,
    ): Promise<CachedManagerApprovalsSnapshot | null> {
      await writeChain;
      return loadByVerifiedSlugInternal(serverUrl, orgSlug, userId);
    },

    async save(
      snapshot: SaveManagerApprovalsSnapshotInput,
      options?: { expectedEpoch?: number },
    ): Promise<boolean> {
      return enqueue(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== epochValue) {
          return false;
        }
        const sanitized = sanitizeManagerApprovalsSnapshot({ v: 1, ...snapshot });
        if (!sanitized) return false;

        const { snapshot: bounded, chunks } = fitToChunkBudget(sanitized);
        if (chunks.length > MAX_CHUNKS) return false;

        const prevMeta = parseMeta(await store.get(META_KEY));
        const prevStage = parseStage(await store.get(STAGE_KEY));
        // Clean up any orphaned chunks from an earlier failed save before replacing STAGE_KEY,
        // so clear() / privacy wipe never leaves abandoned staging chunks behind.
        if (prevStage && prevStage.gen !== prevMeta?.gen) {
          await deleteGenerationChunks(prevStage.gen, prevStage.chunks);
        }
        const nextGen = Math.max(prevMeta?.gen ?? 0, prevStage?.gen ?? 0) + 1;

        const stageRecord: CacheStage = {
          v: CACHE_VERSION,
          gen: nextGen,
          chunks: chunks.length,
        };
        await store.set(STAGE_KEY, JSON.stringify(stageRecord));
        for (let i = 0; i < chunks.length; i += 1) {
          await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
        }

        // Re-check epoch after staging so a concurrent sign-out or org switch cannot be overwritten.
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== epochValue) {
          await deleteGenerationChunks(nextGen, chunks.length);
          await store.remove(STAGE_KEY);
          return false;
        }

        const nextMeta: CacheMeta = {
          v: CACHE_VERSION,
          gen: nextGen,
          serverUrl: bounded.serverUrl,
          orgId: bounded.orgId,
          orgSlug: bounded.orgSlug,
          userId: bounded.userId,
          isManagerScoped: true,
          savedAt: bounded.savedAt,
          chunks: chunks.length,
        };
        const verifiedRecord: VerifiedOrgRecord = {
          v: CACHE_VERSION,
          serverUrl: bounded.serverUrl,
          orgSlug: bounded.orgSlug,
          orgId: bounded.orgId,
          userId: bounded.userId,
          savedAt: bounded.savedAt,
        };
        await store.set(META_KEY, JSON.stringify(nextMeta));
        await store.set(VERIFIED_ORG_KEY, JSON.stringify(verifiedRecord));
        await store.remove(STAGE_KEY);

        if (prevMeta && prevMeta.gen !== nextGen) {
          await deleteGenerationChunks(prevMeta.gen, prevMeta.chunks);
        }
        if (prevStage && prevStage.gen !== nextGen && prevStage.gen !== prevMeta?.gen) {
          await deleteGenerationChunks(prevStage.gen, prevStage.chunks);
        }
        return true;
      });
    },

    async clearScope(scope: ManagerApprovalsCacheScope): Promise<void> {
      epochValue += 1;
      await enqueue(async () => {
        const meta = parseMeta(await store.get(META_KEY));
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          await clearInternal();
        }
      });
    },

    async clear(): Promise<void> {
      epochValue += 1;
      await enqueue(async () => {
        await clearInternal();
      });
    },
  };
}
