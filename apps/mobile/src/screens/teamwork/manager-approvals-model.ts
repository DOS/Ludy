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
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type {
  CachedAutomationProposal,
  CachedExpenseEffectiveStatus,
  CachedExpensePendingInboxProposal,
  CachedManagerApprovalExpense,
  CachedManagerApprovalProject,
  CachedManagerApprovalsSnapshot,
  CachedSubmittedTimeEntry,
} from './manager-approvals-cache.ts';
import { canUseTeamwork, isOrgManagerRole, type TeamworkErrorKind } from './model.ts';

export const MAX_APPROVAL_PROJECTS = 8;
export const APPROVAL_PROJECTS_FETCH_LIMIT = 50;
export const APPROVAL_TIME_SUMMARY_LIMIT = 50;
export const MAX_TIMESHEET_PAGES_PER_PROJECT = 4;
export const APPROVAL_EXPENSES_LIST_LIMIT = 50;
export const MAX_EXPENSE_PAGES_PER_PROJECT = 4;
export const APPROVAL_AUTOMATIONS_LIST_LIMIT = 30;
export const MAX_PENDING_VOUCHER_DETAIL_PRECHECKS = 20;
export const MAX_TIMESHEET_BATCH_SIZE = 200;
export const MAX_TIMESHEET_REJECTION_NOTE_LEN = 500;
export const MAX_AUTOMATION_DECISION_NOTE_LEN = 500;

const MONEY_SCALE_DIGITS = 4;
const MONEY_SCALE_FACTOR = 10_000n;
const DECIMAL_INPUT_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;
const EXCHANGE_RATE_RE = /^\d{1,13}(\.\d{1,10})?$/;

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

export type ManagerApprovalsFilter = 'all' | 'timesheets' | 'expenses' | 'automations';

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
  };
  inbox: {
    list: LudyClient['inbox']['list'];
    get?: LudyClient['inbox']['get'];
  };
}

export type ManagerApprovalActionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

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
    code === 'TIME_ENTRY_INVALID_APPROVAL_STATE'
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

export function validateExchangeRateInput(
  raw: string,
): { ok: true; value: string } | { ok: false; reason: 'invalid' } {
  const trimmed = raw.trim().replace(/,/g, '');
  if (!EXCHANGE_RATE_RE.test(trimmed) || !/[1-9]/.test(trimmed)) {
    return { ok: false, reason: 'invalid' };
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
} {
  if (!snapshot) {
    return { total: 0, timesheets: 0, expenses: 0, automations: 0 };
  }
  const timesheets = snapshot.timesheets.length;
  const expenses = snapshot.expenses.length;
  const automations = snapshot.automations.length;
  return {
    total: timesheets + expenses + automations,
    timesheets,
    expenses,
    automations,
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
        projects: [],
        truncated: false,
        timesheetsTruncated: false,
        expensesTruncated: false,
        totalManageableProjects: 0,
        partialFailureCount: 0,
        timesheets: [],
        expenses: [],
        automations: [],
      },
    };
  }

  // Fan out bounded multi-project reads + pending inbox lookup concurrently in one parallel wave.
  const [perProjectSettled, inboxSettled] = await Promise.all([
    Promise.all(
      selected.map(async (project) => {
        const [timeRes, expRes, autoRes] = await Promise.allSettled([
          fetchProjectTimeSummaryPages(input.client, project.id, input.onKernelError),
          fetchProjectExpensePages(input.client, project.id, input.onKernelError),
          input.client.projects.automations.proposalsList({
            projectId: project.id,
            status: 'pending',
            limit: APPROVAL_AUTOMATIONS_LIST_LIMIT,
          }),
        ]);
        return { project, timeRes, expRes, autoRes };
      }),
    ),
    Promise.allSettled([input.client.inbox.list({ status: 'pending' })]),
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
    for (const outcome of [row.timeRes, row.expRes, row.autoRes]) {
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

  // Pre-check server four-eyes / eligibility status (`canApprove`, `approveReason`, `canReject`)
  // for matched pending Finance vouchers (bounded to avoid N+1 fan-out; vouchers beyond the
  // MAX_PENDING_VOUCHER_DETAIL_PRECHECKS cap intentionally retain `canApprove: null` and rely on
  // server enforcement + client recovery on FOUR_EYES_REQUIRED / NOT_ELIGIBLE).
  if (input.client.inbox.get && pendingInboxById.size > 0) {
    const matchedPendingProposalIds = new Set<string>();
    for (const row of perProjectSettled) {
      if (row.expRes.status !== 'fulfilled') continue;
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
  let timesheetsTruncated = false;
  let expensesTruncated = false;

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
  }

  timesheets.sort((a, b) => (b.submittedAt ?? b.startedAt).localeCompare(a.submittedAt ?? a.startedAt));
  expenses.sort((a, b) => b.incurredOn.localeCompare(a.incurredOn));
  automations.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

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
      projects,
      truncated,
      timesheetsTruncated,
      expensesTruncated,
      totalManageableProjects: totalManageable,
      partialFailureCount,
      timesheets,
      expenses,
      automations,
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
