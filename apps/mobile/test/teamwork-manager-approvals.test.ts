// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 35C Slice 2 (#10833): Mobile Manager Approvals Hub
// (Timesheets, Project Expenses & Finance Voucher handoffs, Automation/AI Proposals),
// pure BigInt decimal-string money arithmetic, strict role & scope gating, bounded multi-project
// aggregation, encrypted SecureStore cache, wipe wiring, and i18n/hygiene invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import type { StepUpGate } from '../src/auth/step-up.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES,
  createTeamworkManagerApprovalsCache,
  type CachedManagerApprovalsSnapshot,
} from '../src/screens/teamwork/manager-approvals-cache.ts';
import {
  APPROVAL_EXPENSES_LIST_LIMIT,
  APPROVAL_TIME_SUMMARY_LIMIT,
  MAX_APPROVAL_PROJECTS,
  MAX_EXPENSE_PAGES_PER_PROJECT,
  MAX_TIMESHEET_PAGES_PER_PROJECT,
  MAX_TIMESHEET_REJECTION_NOTE_LEN,
  approveAutomationProposalOnServer,
  approveExpenseFinanceVoucherOnServer,
  automationProposalRequiresConfirmation,
  automationProposalRequiresFullReview,
  canAccessManagerApprovals,
  canApproveSubmittedTimeEntry,
  createManagerApprovalActionLock,
  decideTimesheetsOnServer,
  extractAutomationFullText,
  groupSubmittedTimesheets,
  isTimeEntryHandoffLocked,
  loadManagerApprovalsFromServer,
  normalizeManagerApprovalsError,
  proposeExpenseFinanceVoucherOnServer,
  rejectAutomationProposalOnServer,
  rejectExpenseFinanceVoucherOnServer,
  resetExpenseRejectedProposalOnServer,
  selectManageableApprovalProjects,
  sumDecimalMoneyStrings,
  sumMoneyByCurrency,
  summarizeAutomationPayload,
  validateAutomationDecisionNote,
  validateExchangeRateInput,
  validateTimesheetRejectionNote,
  type ManagerApprovalsClient,
  type PendingInboxListApiResult,
  type ProjectAutomationProposalsListApiResult,
  type ProjectExpensesListApiResult,
  type ProjectExpensesLiveFinanceStatusApiResult,
  type ProjectTimeSummaryApiResult,
  type ProjectsListResult,
} from '../src/screens/teamwork/manager-approvals-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const ENTRY_1_ID = '01950000-0000-7000-8000-000000000701';
const ENTRY_2_ID = '01950000-0000-7000-8000-000000000702';
const ENTRY_DRAFT_ID = '01950000-0000-7000-8000-000000000703';
const ENTRY_RUNNING_ID = '01950000-0000-7000-8000-000000000704';
const EXPENSE_1_ID = '01950000-0000-7000-8000-000000000801';
const EXPENSE_2_ID = '01950000-0000-7000-8000-000000000802';
const EXPENSE_POSTED_ID = '01950000-0000-7000-8000-000000000803';
const PROPOSAL_VOUCHER_ID = '01950000-0000-7000-8000-000000000901';
const AUTO_PROPOSAL_1_ID = '01950000-0000-7000-8000-000000000a01';
const AUTO_PROPOSAL_2_ID = '01950000-0000-7000-8000-000000000a02';
const TASK_1_ID = '01950000-0000-7000-8000-000000000b01';

const encoder = new TextEncoder();

function makeProjectRow(index: number, canManage = true, status: 'active' | 'on_hold' | 'archived' = 'active') {
  const hex = index.toString(16).padStart(4, '0');
  return {
    id: `01950000-0000-7000-8000-00000005${hex}`,
    name: `Dự án khách hàng số ${index}`,
    description: null,
    ownerUserId: USER_1_ID,
    ownerName: 'Minh Tran',
    status,
    visibility: 'org' as const,
    costAlertTier: 'none' as const,
    targetOn: '2026-12-31',
    healthStatus: 'on_track' as const,
    memberCount: 4,
    openTaskCount: 5,
    doneTaskCount: 3,
    canManage,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
}

function makeTimeSummaryResult(projectId: string): ProjectTimeSummaryApiResult {
  const emptyTotals = {
    entryCount: 4,
    totalMinutes: 300,
    billableMinutes: 180,
    nonBillableMinutes: 120,
    totalHours: '5.00',
    billableHours: '3.00',
    nonBillableHours: '2.00',
    billableAmount: '1500000.00',
    unbilledBillableMinutes: 180,
    unbilledBillableAmount: '1500000.00',
  };
  return {
    projectId,
    timeZone: 'Asia/Ho_Chi_Minh',
    canWrite: true,
    canManageProject: true,
    activeTimer: null,
    totals: emptyTotals,
    byTask: [],
    byMember: [],
    totalEntries: 4,
    hasMore: false,
    projectCurrency: 'VND',
    entries: [
      {
        id: ENTRY_1_ID,
        projectId,
        taskId: TASK_1_ID,
        taskTitle: 'Thiết kế luồng thanh toán',
        userId: USER_2_ID,
        userDisplayName: 'Lan Pham',
        startedAt: '2026-12-19T02:00:00.000Z',
        endedAt: '2026-12-19T04:00:00.000Z',
        durationMinutes: 120,
        billable: true,
        hourlyRate: '500000',
        billableAmount: '1000000.00',
        note: 'Hoàn thiện bản thiết kế',
        billedAt: null,
        invoiceRef: null,
        approvalStatus: 'submitted',
        submittedAt: '2026-12-19T09:00:00.000Z',
        submittedBy: USER_2_ID,
        running: false,
        canManage: true,
        createdAt: '2026-12-19T02:00:00.000Z',
        updatedAt: '2026-12-19T09:00:00.000Z',
      },
      {
        id: ENTRY_2_ID,
        projectId,
        taskId: TASK_1_ID,
        taskTitle: 'Kiểm thử đối soát',
        userId: USER_2_ID,
        userDisplayName: 'Lan Pham',
        startedAt: '2026-12-20T02:00:00.000Z',
        endedAt: '2026-12-20T03:00:00.000Z',
        durationMinutes: 60,
        billable: true,
        hourlyRate: '500000',
        billableAmount: '500000.00',
        note: null,
        billedAt: null,
        invoiceRef: null,
        approvalStatus: 'submitted',
        submittedAt: '2026-12-20T05:00:00.000Z',
        submittedBy: USER_2_ID,
        running: false,
        canManage: true,
        createdAt: '2026-12-20T02:00:00.000Z',
        updatedAt: '2026-12-20T05:00:00.000Z',
      },
      {
        id: ENTRY_DRAFT_ID,
        projectId,
        taskId: null,
        taskTitle: null,
        userId: USER_2_ID,
        userDisplayName: 'Lan Pham',
        startedAt: '2026-12-20T04:00:00.000Z',
        endedAt: '2026-12-20T05:00:00.000Z',
        durationMinutes: 60,
        billable: false,
        hourlyRate: null,
        billableAmount: null,
        note: null,
        billedAt: null,
        invoiceRef: null,
        approvalStatus: 'draft',
        running: false,
        canManage: true,
        createdAt: '2026-12-20T04:00:00.000Z',
        updatedAt: '2026-12-20T05:00:00.000Z',
      },
      {
        id: ENTRY_RUNNING_ID,
        projectId,
        taskId: null,
        taskTitle: null,
        userId: USER_2_ID,
        userDisplayName: 'Lan Pham',
        startedAt: '2026-12-20T06:00:00.000Z',
        endedAt: null,
        durationMinutes: null,
        billable: true,
        hourlyRate: '500000',
        billableAmount: null,
        note: null,
        billedAt: null,
        invoiceRef: null,
        approvalStatus: 'submitted',
        running: true,
        canManage: true,
        createdAt: '2026-12-20T06:00:00.000Z',
        updatedAt: '2026-12-20T06:00:00.000Z',
      },
    ],
  };
}

function makeExpensesListResult(projectId: string): ProjectExpensesListApiResult {
  return {
    projectId,
    projectCurrency: 'VND',
    defaultHourlyCostRate: null,
    totalCount: 3,
    hasMore: false,
    canManageProject: true,
    canWrite: true,
    marginSummary: {
      currency: 'VND',
      defaultHourlyCostRate: null,
      budgetAmount: null,
      laborMinutesTotal: 0,
      laborHoursTotal: '0.00',
      laborCostAmount: '0.0000',
      expenseTotalAmount: '2500000.0000',
      billableExpenseAmount: '1500000.0000',
      unbilledExpenseAmount: '1500000.0000',
      expenseCount: 3,
      totalActualCostAmount: '2500000.0000',
      grossMarginAmount: '-2500000.0000',
      grossMarginPct: null,
      costBurnPct: null,
      costAlertTier: 'none',
      marginStatus: 'none',
      weeklyBurnRateAmount: '0.0000',
      estimatedRunwayWeeks: null,
      hasCostData: true,
    },
    expenses: [
      {
        id: EXPENSE_1_ID,
        projectId,
        budgetLineId: null,
        category: 'travel',
        title: 'Vé máy bay khảo sát hiện trường',
        vendorName: 'Vietnam Airlines',
        incurredOn: '2026-12-19',
        amount: '1500000',
        currency: 'VND',
        billable: true,
        billedAt: null,
        invoiceRef: null,
        voucherHandoffStatus: 'none',
        financeVoucherProposalId: null,
        financeInvoiceDraftId: null,
        note: 'Đi công tác Đà Nẵng',
        createdBy: USER_2_ID,
        createdByDisplayName: 'Lan Pham',
        canManage: true,
        createdAt: '2026-12-19T03:00:00.000Z',
        updatedAt: '2026-12-19T03:00:00.000Z',
      },
      {
        id: EXPENSE_2_ID,
        projectId,
        budgetLineId: null,
        category: 'software',
        title: 'Bản quyền thiết kế tháng 12',
        vendorName: 'Figma',
        incurredOn: '2026-12-18',
        amount: '1000000',
        currency: 'VND',
        billable: false,
        billedAt: null,
        invoiceRef: null,
        voucherHandoffStatus: 'proposed',
        financeVoucherProposalId: PROPOSAL_VOUCHER_ID,
        financeInvoiceDraftId: null,
        note: null,
        createdBy: USER_2_ID,
        createdByDisplayName: 'Lan Pham',
        canManage: true,
        createdAt: '2026-12-18T03:00:00.000Z',
        updatedAt: '2026-12-18T03:00:00.000Z',
      },
      {
        id: EXPENSE_POSTED_ID,
        projectId,
        budgetLineId: null,
        category: 'equipment',
        title: 'Chi phí đã hạch toán',
        vendorName: null,
        incurredOn: '2026-12-10',
        amount: '500000',
        currency: 'VND',
        billable: false,
        billedAt: null,
        invoiceRef: null,
        voucherHandoffStatus: 'posted',
        financeVoucherProposalId: null,
        financeInvoiceDraftId: null,
        note: null,
        createdBy: USER_2_ID,
        createdByDisplayName: 'Lan Pham',
        canManage: true,
        createdAt: '2026-12-10T03:00:00.000Z',
        updatedAt: '2026-12-10T03:00:00.000Z',
      },
    ],
  };
}

function makeLiveFinanceStatusResult(projectId: string): ProjectExpensesLiveFinanceStatusApiResult {
  return {
    projectId,
    financeEnabled: true,
    items: [
      {
        expenseId: EXPENSE_1_ID,
        voucherHandoffStatus: 'none',
        effectiveVoucherStatus: 'none',
        financeVoucherProposalId: null,
        proposalStatus: null,
        proposalCommand: null,
        proposalDecidedAt: null,
        proposalDecisionNote: null,
        voucherId: null,
        voucherCode: null,
        journalEntryId: null,
        voucherVoided: false,
        canResetProposal: false,
        financeInvoiceDraftId: null,
        invoiceRef: null,
        billedAt: null,
        financeDraftState: null,
        financeDraftTotal: null,
        financeDraftInvoiceNumber: null,
      },
      {
        expenseId: EXPENSE_2_ID,
        voucherHandoffStatus: 'proposed',
        effectiveVoucherStatus: 'pending',
        financeVoucherProposalId: PROPOSAL_VOUCHER_ID,
        proposalStatus: 'pending',
        proposalCommand: 'finance.voucher.record',
        proposalDecidedAt: null,
        proposalDecisionNote: null,
        voucherId: null,
        voucherCode: null,
        journalEntryId: null,
        voucherVoided: false,
        canResetProposal: false,
        financeInvoiceDraftId: null,
        invoiceRef: null,
        billedAt: null,
        financeDraftState: null,
        financeDraftTotal: null,
        financeDraftInvoiceNumber: null,
      },
    ],
  };
}

function makeAutomationProposalsResult(projectId: string): ProjectAutomationProposalsListApiResult {
  return {
    projectId,
    proposals: [
      {
        id: AUTO_PROPOSAL_1_ID,
        projectId,
        ruleId: null,
        runId: null,
        taskId: TASK_1_ID,
        milestoneId: null,
        actionType: 'send_portal_reply',
        title: 'Gửi phản hồi cho khách hàng',
        reason: 'Khách hàng hỏi tiến độ bàn giao giai đoạn 1',
        payload: { replyBody: 'Chúng tôi sẽ bàn giao bản dựng vào thứ Sáu tuần này.' },
        status: 'pending',
        tainted: true,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        expiresAt: '2026-12-27T00:00:00.000Z',
        createdBy: null,
        createdAt: '2026-12-20T07:00:00.000Z',
        updatedAt: '2026-12-20T07:00:00.000Z',
        ruleName: 'Portal Auto-Draft',
        taskKey: 'PRJ-12',
        taskTitle: 'Bàn giao bản dựng',
      },
      {
        id: AUTO_PROPOSAL_2_ID,
        projectId,
        ruleId: null,
        runId: null,
        taskId: TASK_1_ID,
        milestoneId: null,
        actionType: 'triage_suggest',
        title: 'Gợi ý gán nhãn ưu tiên',
        reason: 'Hạn hoàn thành còn dưới 48 giờ',
        payload: { summary: 'Đề xuất nâng mức ưu tiên lên Cao' },
        status: 'pending',
        tainted: true,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        expiresAt: null,
        createdBy: null,
        createdAt: '2026-12-20T06:00:00.000Z',
        updatedAt: '2026-12-20T06:00:00.000Z',
        ruleName: null,
        taskKey: 'PRJ-12',
        taskTitle: 'Bàn giao bản dựng',
      },
    ],
  };
}

function makePendingInboxList(): PendingInboxListApiResult {
  return [
    {
      id: PROPOSAL_VOUCHER_ID,
      kind: 'finance.cash_voucher',
      status: 'pending',
      title: 'Phiếu chi: Bản quyền thiết kế tháng 12',
      direction: null,
      revision: 2,
      sellerName: 'Figma',
      buyerName: null,
      legalEntityId: null,
      total: '1000000',
      issueDate: '2026-12-18',
      failedChecks: 0,
      warnChecks: 0,
      unclassifiedLines: 0,
      learnedRuleIds: [],
      otherRuleLines: 0,
      signatureStatus: null,
      duplicateOf: null,
      createdAt: '2026-12-18T04:00:00.000Z',
      requestedByAgent: null,
      requestedByMcp: null,
      extracted: false,
      expiredAfterDays: null,
      voided: false,
    },
  ];
}

function makeFakeClient(overrides?: {
  list?: ManagerApprovalsClient['projects']['list'];
  timeSummary?: ManagerApprovalsClient['projects']['timeSummary'];
  batchApprove?: ManagerApprovalsClient['projects']['timesheet']['batchApprove'];
  expensesList?: ManagerApprovalsClient['projects']['expenses']['list'];
  liveFinanceStatus?: ManagerApprovalsClient['projects']['expenses']['liveFinanceStatus'];
  proposeFinanceVoucher?: ManagerApprovalsClient['projects']['expenses']['proposeFinanceVoucher'];
  resetRejectedProposal?: ManagerApprovalsClient['projects']['expenses']['resetRejectedProposal'];
  proposalsList?: ManagerApprovalsClient['projects']['automations']['proposalsList'];
  proposalApprove?: ManagerApprovalsClient['projects']['automations']['proposalApprove'];
  proposalReject?: ManagerApprovalsClient['projects']['automations']['proposalReject'];
  inboxList?: ManagerApprovalsClient['inbox']['list'];
  inboxGet?: ManagerApprovalsClient['inbox']['get'];
}): ManagerApprovalsClient {
  const defaultList: ProjectsListResult = {
    projects: [
      { ...makeProjectRow(1, true, 'active'), id: PROJECT_1_ID, name: 'Triển khai bán lẻ Q4' },
    ],
    canWrite: true,
    truncated: false,
  };
  return {
    projects: {
      list: overrides?.list ?? (vi.fn(async () => defaultList) as unknown as ManagerApprovalsClient['projects']['list']),
      timeSummary:
        overrides?.timeSummary ??
        (vi.fn(async ({ projectId }) => makeTimeSummaryResult(projectId)) as unknown as ManagerApprovalsClient['projects']['timeSummary']),
      timesheet: {
        batchApprove:
          overrides?.batchApprove ??
          (vi.fn(async ({ entryIds, decision }) => ({
            decision,
            updatedCount: entryIds.length,
            entryIds,
            decidedAt: '2026-12-20T10:00:00.000Z',
          })) as unknown as ManagerApprovalsClient['projects']['timesheet']['batchApprove']),
      },
      expenses: {
        list:
          overrides?.expensesList ??
          (vi.fn(async ({ projectId }) => makeExpensesListResult(projectId)) as unknown as ManagerApprovalsClient['projects']['expenses']['list']),
        liveFinanceStatus:
          overrides?.liveFinanceStatus ??
          (vi.fn(async ({ projectId }) => makeLiveFinanceStatusResult(projectId)) as unknown as ManagerApprovalsClient['projects']['expenses']['liveFinanceStatus']),
        proposeFinanceVoucher:
          overrides?.proposeFinanceVoucher ??
          (vi.fn(async ({ projectId, expenseId: _expenseId, mode, exchangeRate }) => ({
            expense: makeExpensesListResult(projectId).expenses[0]!,
            proposalId: PROPOSAL_VOUCHER_ID,
            mode: mode ?? 'cash_voucher',
            voucherCommand: 'finance.voucher.record' as const,
            originalAmount: '1500000',
            originalCurrency: 'VND' as const,
            vndAmount: '1500000',
            exchangeRate: exchangeRate ?? null,
            marginSummary: makeExpensesListResult(projectId).marginSummary,
          })) as unknown as ManagerApprovalsClient['projects']['expenses']['proposeFinanceVoucher']),
        resetRejectedProposal:
          overrides?.resetRejectedProposal ??
          (vi.fn(async ({ projectId }) => ({
            expense: makeExpensesListResult(projectId).expenses[1]!,
            previousProposalId: PROPOSAL_VOUCHER_ID,
            previousProposalStatus: 'rejected',
            marginSummary: makeExpensesListResult(projectId).marginSummary,
          })) as unknown as ManagerApprovalsClient['projects']['expenses']['resetRejectedProposal']),
      },
      automations: {
        proposalsList:
          overrides?.proposalsList ??
          (vi.fn(async ({ projectId }) => makeAutomationProposalsResult(projectId)) as unknown as ManagerApprovalsClient['projects']['automations']['proposalsList']),
        proposalApprove:
          overrides?.proposalApprove ??
          (vi.fn(async ({ projectId }) => ({
            proposal: { ...makeAutomationProposalsResult(projectId).proposals[0]!, status: 'approved' as const },
            appliedCount: 1,
          })) as unknown as ManagerApprovalsClient['projects']['automations']['proposalApprove']),
        proposalReject:
          overrides?.proposalReject ??
          (vi.fn(async ({ projectId }) => ({
            proposal: { ...makeAutomationProposalsResult(projectId).proposals[0]!, status: 'rejected' as const },
          })) as unknown as ManagerApprovalsClient['projects']['automations']['proposalReject']),
      },
    },
    inbox: {
      list:
        overrides?.inboxList ??
        (vi.fn(async () => makePendingInboxList()) as unknown as ManagerApprovalsClient['inbox']['list']),
      ...(overrides?.inboxGet ? { get: overrides.inboxGet } : {}),
    },
  };
}

function makeCachedSnapshot(
  overrides: Partial<Omit<CachedManagerApprovalsSnapshot, 'v'>> = {},
): Omit<CachedManagerApprovalsSnapshot, 'v'> {
  return {
    serverUrl: SERVER,
    orgId: ORG_A_ID,
    orgSlug: 'acme-co',
    userId: USER_1_ID,
    isManagerScoped: true,
    savedAt: 1_760_000_000_000,
    financeEnabled: true,
    orgBaseCurrency: 'VND',
    projects: [{ id: PROJECT_1_ID, name: 'Triển khai bán lẻ Q4', status: 'active', currency: 'VND' }],
    truncated: false,
    timesheetsTruncated: false,
    expensesTruncated: false,
    changeOrdersTruncated: false,
    workOrdersTruncated: false,
    cashAdvancesTruncated: false,
    totalManageableProjects: 1,
    partialFailureCount: 0,
    changeOrders: [],
    workOrders: [],
    cashAdvances: [],
    timesheets: [
      {
        id: ENTRY_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Triển khai bán lẻ Q4',
        taskId: TASK_1_ID,
        taskTitle: 'Thiết kế luồng thanh toán',
        userId: USER_2_ID,
        userDisplayName: 'Lan Pham',
        startedAt: '2026-12-19T02:00:00.000Z',
        endedAt: '2026-12-19T04:00:00.000Z',
        durationMinutes: 120,
        billable: true,
        hourlyRate: '500000',
        billableAmount: '1000000.00',
        currency: 'VND',
        note: 'Hoàn thiện bản thiết kế',
        submittedAt: '2026-12-19T09:00:00.000Z',
        canApprove: true,
      },
    ],
    expenses: [
      {
        id: EXPENSE_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Triển khai bán lẻ Q4',
        category: 'travel',
        title: 'Vé máy bay khảo sát hiện trường',
        vendorName: 'Vietnam Airlines',
        incurredOn: '2026-12-19',
        amount: '1500000',
        currency: 'VND',
        billable: true,
        voucherHandoffStatus: 'none',
        financeVoucherProposalId: null,
        effectiveVoucherStatus: 'none',
        proposalStatus: null,
        proposalDecisionNote: null,
        canResetProposal: false,
        financeEnabled: true,
        pendingInboxProposal: null,
        note: 'Đi công tác Đà Nẵng',
        createdByDisplayName: 'Lan Pham',
      },
    ],
    automations: [
      {
        id: AUTO_PROPOSAL_1_ID,
        projectId: PROJECT_1_ID,
        projectName: 'Triển khai bán lẻ Q4',
        taskId: TASK_1_ID,
        taskKey: 'PRJ-12',
        taskTitle: 'Bàn giao bản dựng',
        ruleName: 'Portal Auto-Draft',
        actionType: 'send_portal_reply',
        title: 'Gửi phản hồi cho khách hàng',
        reason: 'Khách hàng hỏi tiến độ bàn giao giai đoạn 1',
        payloadSummary: 'Chúng tôi sẽ bàn giao bản dựng vào thứ Sáu tuần này.',
        payloadFullText: 'Chúng tôi sẽ bàn giao bản dựng vào thứ Sáu tuần này.',
        payloadTruncated: false,
        tainted: true,
        expiresAt: '2026-12-27T00:00:00.000Z',
        createdAt: '2026-12-20T07:00:00.000Z',
        updatedAt: '2026-12-20T07:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

describe('Pure BigInt decimal-string money arithmetic', () => {
  it('sums decimal strings without floating-point drift and preserves large VND integers', () => {
    expect(sumDecimalMoneyStrings(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalMoneyStrings(['1500000', '2500000', '500000.50'])).toBe('4500000.5');
    expect(sumDecimalMoneyStrings(['9007199254740993', '10'])).toBe('9007199254741003');
    expect(sumDecimalMoneyStrings(['-125000.25', '125000.25'])).toBe('0');
    expect(sumDecimalMoneyStrings(['1.00005', '0'])).toBe('1.0001');
    expect(sumDecimalMoneyStrings(['', 'not-a-number', '10.2500'])).toBe('10.25');
    expect(sumDecimalMoneyStrings([])).toBe('0');
  });

  it('groups decimal totals by currency with VND first', () => {
    const grouped = sumMoneyByCurrency([
      { amount: '10.50', currency: 'USD' },
      { amount: '1500000', currency: 'VND' },
      { amount: '0.25', currency: 'usd' },
      { amount: '500000', currency: 'VND' },
      { amount: '20', currency: 'EUR' },
    ]);
    expect(grouped).toEqual([
      { currency: 'VND', total: '2000000' },
      { currency: 'EUR', total: '20' },
      { currency: 'USD', total: '10.75' },
    ]);
  });
});

describe('Role and scope gating (zero manager RPCs when gated off)', () => {
  it('enforces exact role and project-manageability access gates', () => {
    expect(canAccessManagerApprovals({ role: 'viewer', projects: [makeProjectRow(1, true)] })).toBe(false);
    expect(canAccessManagerApprovals({ role: null, projects: [makeProjectRow(1, true)] })).toBe(false);
    expect(canAccessManagerApprovals({ role: 'owner', projects: [] })).toBe(true);
    expect(canAccessManagerApprovals({ role: 'admin', projects: [] })).toBe(true);
    expect(canAccessManagerApprovals({ role: 'member', projects: [] })).toBe(false);
    expect(canAccessManagerApprovals({ role: 'member', projects: [makeProjectRow(1, false)] })).toBe(false);
    expect(
      canAccessManagerApprovals({ role: 'member', projects: [makeProjectRow(1, true, 'archived')] }),
    ).toBe(false);
    expect(
      canAccessManagerApprovals({ role: 'member', projects: [makeProjectRow(1, true, 'active')] }),
    ).toBe(true);
    expect(
      canAccessManagerApprovals({ role: 'member', projects: [makeProjectRow(1, true, 'on_hold')] }),
    ).toBe(true);
  });

  it('fires zero RPCs for viewers and non-managing members', async () => {
    const client = makeFakeClient({
      list: vi.fn(async () => ({
        projects: [makeProjectRow(1, false, 'active')],
        canWrite: true,
        truncated: false,
      })) as unknown as ManagerApprovalsClient['projects']['list'],
    });

    const viewerOutcome = await loadManagerApprovalsFromServer({
      client,
      role: 'viewer',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(viewerOutcome.ok).toBe(false);
    if (!viewerOutcome.ok) expect(viewerOutcome.kind).toBe('forbidden');
    expect(client.projects.list).not.toHaveBeenCalled();
    expect(client.projects.timeSummary).not.toHaveBeenCalled();

    const preloadedMemberOutcome = await loadManagerApprovalsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      preloadedProjects: [makeProjectRow(1, false, 'active')],
    });
    expect(preloadedMemberOutcome.ok).toBe(false);
    expect(client.projects.list).not.toHaveBeenCalled();
    expect(client.projects.timeSummary).not.toHaveBeenCalled();
    expect(client.projects.expenses.list).not.toHaveBeenCalled();
    expect(client.projects.automations.proposalsList).not.toHaveBeenCalled();
    expect(client.inbox.list).not.toHaveBeenCalled();

    const fetchedMemberOutcome = await loadManagerApprovalsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(fetchedMemberOutcome.ok).toBe(false);
    if (!fetchedMemberOutcome.ok) expect(fetchedMemberOutcome.kind).toBe('forbidden');
    expect(client.projects.list).toHaveBeenCalledTimes(1);
    expect(client.projects.timeSummary).not.toHaveBeenCalled();
    expect(client.projects.expenses.list).not.toHaveBeenCalled();
    expect(client.projects.automations.proposalsList).not.toHaveBeenCalled();
    expect(client.inbox.list).not.toHaveBeenCalled();
  });
});

describe('Bounded multi-project aggregation, partial failures, and auth/MFA escalation', () => {
  it('caps fan-out at MAX_APPROVAL_PROJECTS (8) and sets truncated flag', async () => {
    const tenProjects = Array.from({ length: 10 }, (_, idx) => makeProjectRow(idx + 1, true, 'active'));
    const selection = selectManageableApprovalProjects(tenProjects);
    expect(selection.selected).toHaveLength(MAX_APPROVAL_PROJECTS);
    expect(selection.totalManageable).toBe(10);
    expect(selection.truncated).toBe(true);

    const client = makeFakeClient({
      list: vi.fn(async () => ({
        projects: tenProjects,
        canWrite: true,
        truncated: false,
      })) as unknown as ManagerApprovalsClient['projects']['list'],
    });
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'admin',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.truncated).toBe(true);
    expect(outcome.value.totalManageableProjects).toBe(10);
    expect(outcome.value.projects).toHaveLength(MAX_APPROVAL_PROJECTS);
    expect(client.projects.timeSummary).toHaveBeenCalledTimes(MAX_APPROVAL_PROJECTS);
    expect(client.projects.expenses.list).toHaveBeenCalledTimes(MAX_APPROVAL_PROJECTS);
    expect(client.projects.automations.proposalsList).toHaveBeenCalledTimes(MAX_APPROVAL_PROJECTS);
    expect(client.inbox.list).toHaveBeenCalledTimes(1);
  });

  it('aggregates submitted timesheets, unbooked/proposed expenses with live Finance status & pending inbox voucher, and tainted AI proposals', async () => {
    const client = makeFakeClient();
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.partial).toBe(false);
    expect(outcome.value.isManagerScoped).toBe(true);
    // Excludes draft and running entries
    expect(outcome.value.timesheets.map((t) => t.id)).toEqual([ENTRY_2_ID, ENTRY_1_ID]);
    // Excludes already-posted expense, keeps unbooked + proposed with matched pending inbox voucher
    expect(outcome.value.expenses.map((e) => e.id)).toEqual([EXPENSE_1_ID, EXPENSE_2_ID]);
    const proposedExpense = outcome.value.expenses.find((e) => e.id === EXPENSE_2_ID);
    expect(proposedExpense?.pendingInboxProposal).toEqual({
      id: PROPOSAL_VOUCHER_ID,
      revision: 2,
      title: 'Phiếu chi: Bản quyền thiết kế tháng 12',
      total: '1000000',
      status: 'pending',
      canApprove: null,
      approveReason: null,
      canReject: null,
    });
    // Keeps pending tainted AI/automation proposals with safe plain-text summary and updatedAt
    expect(outcome.value.automations).toHaveLength(2);
    expect(outcome.value.automations.every((p) => p.tainted === true)).toBe(true);
    expect(outcome.value.automations[0]?.payloadSummary).toContain('thứ Sáu');
    expect(outcome.value.automations[0]?.updatedAt).toBe('2026-12-20T07:00:00.000Z');
  });

  it('surfaces partial failures via Promise.allSettled without losing loaded items', async () => {
    const client = makeFakeClient({
      proposalsList: vi.fn(async () => {
        throw Object.assign(new Error('temporary error'), { status: 500, code: 'INTERNAL' });
      }) as unknown as ManagerApprovalsClient['projects']['automations']['proposalsList'],
    });
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.partial).toBe(true);
    expect(outcome.value.partialFailureCount).toBe(1);
    expect(outcome.value.timesheets).toHaveLength(2);
    expect(outcome.value.expenses).toHaveLength(2);
    expect(outcome.value.automations).toHaveLength(0);
  });

  it('escalates MFA and auth errors via onKernelError', async () => {
    const onKernelError = vi.fn();
    const mfaClient = makeFakeClient({
      timeSummary: vi.fn(async () => {
        throw Object.assign(new Error('mfa required'), { status: 403, code: 'MFA_REQUIRED' });
      }) as unknown as ManagerApprovalsClient['projects']['timeSummary'],
    });
    const mfaOutcome = await loadManagerApprovalsFromServer({
      client: mfaClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      onKernelError,
    });
    expect(mfaOutcome.ok).toBe(false);
    if (!mfaOutcome.ok) expect(mfaOutcome.kind).toBe('mfa');
    expect(onKernelError).toHaveBeenCalledTimes(1);
  });

  it('paginates timeSummary beyond 50 non-submitted entries to surface older submitted timesheets', async () => {
    const base = makeTimeSummaryResult(PROJECT_1_ID);
    const sampleSubmitted = base.entries[0]!;
    const sampleDraft = base.entries[2]!;
    const page0Drafts = Array.from({ length: APPROVAL_TIME_SUMMARY_LIMIT }, (_, i) => ({
      ...sampleDraft,
      id: `01950000-0000-7000-8000-0000000f${i.toString(16).padStart(4, '0')}`,
      approvalStatus: 'draft' as const,
      running: false,
    }));
    const page1OlderSubmitted = {
      ...sampleSubmitted,
      id: '01950000-0000-7000-8000-0000000ffff1',
      approvalStatus: 'submitted' as const,
      running: false,
      canManage: true,
    };

    const timeSummaryMock = vi.fn(async ({ offset = 0 }: { projectId: string; limit?: number; offset?: number }) => {
      if (offset === 0) {
        return {
          ...base,
          entries: page0Drafts,
          totalEntries: APPROVAL_TIME_SUMMARY_LIMIT + 1,
          hasMore: true,
        };
      }
      return {
        ...base,
        entries: [page1OlderSubmitted],
        totalEntries: APPROVAL_TIME_SUMMARY_LIMIT + 1,
        hasMore: false,
      };
    });

    const client = makeFakeClient({
      timeSummary: timeSummaryMock as unknown as ManagerApprovalsClient['projects']['timeSummary'],
    });

    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(timeSummaryMock).toHaveBeenCalledTimes(2);
    expect(timeSummaryMock).toHaveBeenNthCalledWith(2, {
      projectId: PROJECT_1_ID,
      limit: APPROVAL_TIME_SUMMARY_LIMIT,
      offset: APPROVAL_TIME_SUMMARY_LIMIT,
    });
    expect(outcome.value.timesheets.map((t) => t.id)).toEqual([page1OlderSubmitted.id]);
    expect(outcome.value.timesheetsTruncated).toBe(false);
  });

  it('caps timeSummary pagination at MAX_TIMESHEET_PAGES_PER_PROJECT and flags timesheetsTruncated', async () => {
    const base = makeTimeSummaryResult(PROJECT_1_ID);
    const sampleDraft = base.entries[2]!;
    const timeSummaryMock = vi.fn(async ({ offset = 0 }: { projectId: string; limit?: number; offset?: number }) => {
      const entries = Array.from({ length: APPROVAL_TIME_SUMMARY_LIMIT }, (_, i) => ({
        ...sampleDraft,
        id: `01950000-0000-7000-8000-000000e${(offset + i).toString(16).padStart(5, '0')}`,
        approvalStatus: 'draft' as const,
        running: false,
      }));
      return {
        ...base,
        entries,
        totalEntries: 500,
        hasMore: true,
      };
    });

    const client = makeFakeClient({
      timeSummary: timeSummaryMock as unknown as ManagerApprovalsClient['projects']['timeSummary'],
    });

    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(timeSummaryMock).toHaveBeenCalledTimes(MAX_TIMESHEET_PAGES_PER_PROJECT);
    expect(outcome.value.timesheetsTruncated).toBe(true);
  });

  it('paginates expenses beyond 50 posted rows, caps at MAX_EXPENSE_PAGES_PER_PROJECT, and ignores non-finance inbox IDs', async () => {
    const baseExpenses = makeExpensesListResult(PROJECT_1_ID);
    const samplePosted = baseExpenses.expenses[2]!;
    const sampleUnbooked = baseExpenses.expenses[0]!;
    const sampleProposed = baseExpenses.expenses[1]!;

    const page0Posted = Array.from({ length: APPROVAL_EXPENSES_LIST_LIMIT }, (_, i) => ({
      ...samplePosted,
      id: `01950000-0000-7000-8000-000000d0${i.toString(16).padStart(4, '0')}`,
      voucherHandoffStatus: 'posted' as const,
    }));
    const page1OlderPending = {
      ...sampleUnbooked,
      id: '01950000-0000-7000-8000-000000d0fff1',
      voucherHandoffStatus: 'none' as const,
    };

    const expensesListMock = vi.fn(async ({ offset = 0 }: { projectId: string; limit?: number; offset?: number }) => {
      if (offset === 0) {
        return {
          ...baseExpenses,
          expenses: page0Posted,
          totalCount: APPROVAL_EXPENSES_LIST_LIMIT + 2,
          hasMore: true,
        };
      }
      return {
        ...baseExpenses,
        expenses: [page1OlderPending, sampleProposed],
        totalCount: APPROVAL_EXPENSES_LIST_LIMIT + 2,
        hasMore: false,
      };
    });

    // Non-finance inbox item sharing the exact same ID must not be matched as a Finance voucher
    const nonFinanceInbox = vi.fn(async () => [
      {
        ...makePendingInboxList()[0]!,
        kind: 'social.post_publish',
      },
    ]) as unknown as ManagerApprovalsClient['inbox']['list'];

    const client = makeFakeClient({
      expensesList: expensesListMock as unknown as ManagerApprovalsClient['projects']['expenses']['list'],
      inboxList: nonFinanceInbox,
    });

    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(expensesListMock).toHaveBeenCalledTimes(2);
    expect(outcome.value.expensesTruncated).toBe(false);
    expect(outcome.value.expenses.map((e) => e.id)).toContain(page1OlderPending.id);
    const matchedProposed = outcome.value.expenses.find((e) => e.id === sampleProposed.id);
    expect(matchedProposed?.pendingInboxProposal).toBeNull();

    // Cap at MAX_EXPENSE_PAGES_PER_PROJECT and set expensesTruncated = true
    const infiniteExpensesMock = vi.fn(async ({ offset = 0 }: { projectId: string; limit?: number; offset?: number }) => ({
      ...baseExpenses,
      expenses: Array.from({ length: APPROVAL_EXPENSES_LIST_LIMIT }, (_, i) => ({
        ...samplePosted,
        id: `01950000-0000-7000-8000-000000d${(offset + i).toString(16).padStart(5, '0')}`,
        voucherHandoffStatus: 'posted' as const,
      })),
      totalCount: 500,
      hasMore: true,
    }));
    const cappedClient = makeFakeClient({
      expensesList: infiniteExpensesMock as unknown as ManagerApprovalsClient['projects']['expenses']['list'],
    });
    const cappedOutcome = await loadManagerApprovalsFromServer({
      client: cappedClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(cappedOutcome.ok).toBe(true);
    if (!cappedOutcome.ok) return;
    expect(infiniteExpensesMock).toHaveBeenCalledTimes(MAX_EXPENSE_PAGES_PER_PROJECT);
    expect(cappedOutcome.value.expensesTruncated).toBe(true);
  });

  it('preserves full unsliced send_portal_reply text in payloadFullText for human review before approval', async () => {
    const longReply = `${'A'.repeat(200)} TAIL_COMMITMENT_CLAUSE_2026`;
    const client = makeFakeClient({
      proposalsList: vi.fn(async ({ projectId }) => ({
        projectId,
        proposals: [
          {
            ...makeAutomationProposalsResult(projectId).proposals[0]!,
            payload: { replyBody: longReply },
          },
        ],
      })) as unknown as ManagerApprovalsClient['projects']['automations']['proposalsList'],
    });

    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const item = outcome.value.automations[0]!;
    expect(item.payloadSummary.length).toBeLessThan(longReply.length);
    expect(item.payloadFullText).toBe(longReply);
    expect(item.payloadTruncated).toBe(false);
    expect(extractAutomationFullText('send_portal_reply', { replyBody: longReply })).toBe(longReply);
    expect(automationProposalRequiresFullReview('send_portal_reply')).toBe(true);
    expect(automationProposalRequiresFullReview('draft_portal_reply')).toBe(true);
    expect(automationProposalRequiresFullReview('bulk_edit')).toBe(true);
    expect(automationProposalRequiresFullReview('summarize_thread')).toBe(true);
    expect(automationProposalRequiresFullReview('triage_suggest')).toBe(false);
    expect(automationProposalRequiresConfirmation('draft_portal_reply')).toBe(true);

    const longSummary = `${'S'.repeat(210)} CRITICAL_DECISION_SUMMARY_2026`;
    expect(extractAutomationFullText('summarize_thread', { summaryText: longSummary })).toBe(longSummary);
    expect(extractAutomationFullText('summarize_thread', { summaryText: '   ' })).toBeNull();
    expect(extractAutomationFullText('summarize_thread', { title: 'Decoy title only' })).toBeNull();

    const draftReplyFull = extractAutomationFullText('draft_portal_reply', {
      feedbackId: TASK_1_ID,
      replyBody: longReply,
      portalLinkId: PROJECT_1_ID,
      title: 'Decoy draft title',
      bodyMd: 'Decoy draft body that backend will ignore when feedbackId + replyBody are set',
    });
    expect(draftReplyFull).toBe(longReply);

    const draftUpdateFull = extractAutomationFullText('draft_portal_reply', {
      portalLinkId: PROJECT_1_ID,
      title: 'Weekly update',
      bodyMd: 'Full markdown draft body',
    });
    expect(draftUpdateFull).toBe('Weekly update\n\nFull markdown draft body');

    const bulkEditPayload = {
      taskIds: [TASK_1_ID, ENTRY_1_ID],
      columnId: PROJECT_1_ID,
      priority: 'urgent',
      assigneePositionId: null,
      addLabelIds: [EXPENSE_1_ID],
    };
    const bulkEditFull = extractAutomationFullText('bulk_edit', bulkEditPayload);
    expect(bulkEditFull).toContain(TASK_1_ID);
    expect(bulkEditFull).toContain(ENTRY_1_ID);
    expect(bulkEditFull).toContain(`columnId: ${PROJECT_1_ID}`);
    expect(bulkEditFull).toContain('priority: urgent');
    expect(bulkEditFull).toContain('assigneePositionId: (clear)');
    expect(bulkEditFull).toContain(`addLabelIds (1) ${EXPENSE_1_ID}`);
  });

  it('marks self-submitted time entries as non-approvable for non-admin project owners while allowing owner/admin approval', async () => {
    expect(canApproveSubmittedTimeEntry('member', USER_1_ID, USER_1_ID)).toBe(false);
    expect(canApproveSubmittedTimeEntry('member', USER_1_ID, USER_2_ID)).toBe(true);
    expect(canApproveSubmittedTimeEntry('owner', USER_1_ID, USER_1_ID)).toBe(true);
    expect(canApproveSubmittedTimeEntry('admin', USER_1_ID, USER_1_ID)).toBe(true);

    const baseTime = makeTimeSummaryResult(PROJECT_1_ID);
    const ownEntry = {
      ...baseTime.entries[0]!,
      id: ENTRY_1_ID,
      userId: USER_1_ID,
      userDisplayName: 'Minh Tran',
      canManage: true,
    };
    const otherEntry = {
      ...baseTime.entries[1]!,
      id: ENTRY_2_ID,
      userId: USER_2_ID,
      userDisplayName: 'Lan Pham',
      canManage: true,
    };
    const client = makeFakeClient({
      timeSummary: vi.fn(async () => ({
        ...baseTime,
        entries: [ownEntry, otherEntry],
      })) as unknown as ManagerApprovalsClient['projects']['timeSummary'],
    });

    const memberOutcome = await loadManagerApprovalsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(memberOutcome.ok).toBe(true);
    if (!memberOutcome.ok) return;
    const ownLoaded = memberOutcome.value.timesheets.find((e) => e.id === ENTRY_1_ID);
    const otherLoaded = memberOutcome.value.timesheets.find((e) => e.id === ENTRY_2_ID);
    expect(ownLoaded?.canApprove).toBe(false);
    expect(otherLoaded?.canApprove).toBe(true);
    const groups = groupSubmittedTimesheets(memberOutcome.value.timesheets);
    const ownGroup = groups.find((g) => g.userId === USER_1_ID);
    expect(ownGroup?.entryIds).toEqual([ENTRY_1_ID]);
    expect(ownGroup?.approvableEntryIds).toEqual([]);
  });

  it('excludes billed or handed-off submitted time entries so batch approve/reject never hits 409 TIME_ENTRY_HANDOFF_LOCKED', async () => {
    expect(isTimeEntryHandoffLocked({ billedAt: null, financeDraftId: null, hrContractorPayoutId: null })).toBe(false);
    expect(isTimeEntryHandoffLocked({ billedAt: '2026-12-20T05:00:00.000Z' })).toBe(true);
    expect(isTimeEntryHandoffLocked({ billedAt: null, financeDraftId: EXPENSE_1_ID })).toBe(true);
    expect(isTimeEntryHandoffLocked({ billedAt: null, hrContractorPayoutId: EXPENSE_2_ID })).toBe(true);

    const baseTime = makeTimeSummaryResult(PROJECT_1_ID);
    const openSubmitted = { ...baseTime.entries[0]!, id: ENTRY_1_ID, billedAt: null };
    const billedSubmitted = {
      ...baseTime.entries[1]!,
      id: ENTRY_2_ID,
      billedAt: '2026-12-20T06:00:00.000Z',
    };
    const financeLockedSubmitted = {
      ...baseTime.entries[1]!,
      id: '01950000-0000-7000-8000-000000000709',
      billedAt: null,
      financeDraftId: EXPENSE_1_ID,
    };
    const hrLockedSubmitted = {
      ...baseTime.entries[1]!,
      id: '01950000-0000-7000-8000-000000000710',
      billedAt: null,
      hrContractorPayoutId: EXPENSE_2_ID,
    };
    const client = makeFakeClient({
      timeSummary: vi.fn(async () => ({
        ...baseTime,
        entries: [openSubmitted, billedSubmitted, financeLockedSubmitted, hrLockedSubmitted],
      })) as unknown as ManagerApprovalsClient['projects']['timeSummary'],
    });

    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.timesheets.map((t) => t.id)).toEqual([ENTRY_1_ID]);
    const groups = groupSubmittedTimesheets(outcome.value.timesheets);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.entryIds).toEqual([ENTRY_1_ID]);
    expect(groups[0]?.approvableEntryIds).toEqual([ENTRY_1_ID]);
  });

  it('pre-checks pending Finance voucher four-eyes separation via inbox.get and handles drift or transient errors cleanly', async () => {
    const inboxGetMock = vi.fn(async ({ id }: { id: string }) => ({
      ...makePendingInboxList()[0]!,
      id,
      revision: 3,
      total: '1000000',
      status: 'pending' as const,
      canApprove: false,
      approveReason: 'four_eyes' as const,
      coAuthor: false,
      canEdit: true,
      canReject: true,
    })) as unknown as ManagerApprovalsClient['inbox']['get'];

    const client = makeFakeClient({ inboxGet: inboxGetMock });
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(inboxGetMock).toHaveBeenCalledTimes(1);
    expect(inboxGetMock).toHaveBeenCalledWith({ id: PROPOSAL_VOUCHER_ID });
    const proposedExpense = outcome.value.expenses.find((e) => e.id === EXPENSE_2_ID);
    expect(proposedExpense?.pendingInboxProposal).toEqual({
      id: PROPOSAL_VOUCHER_ID,
      revision: 3,
      title: 'Phiếu chi: Bản quyền thiết kế tháng 12',
      total: '1000000',
      status: 'pending',
      canApprove: false,
      approveReason: 'four_eyes',
      canReject: true,
    });

    // If inbox.get reveals the voucher was already decided elsewhere, drop pendingInboxProposal.
    const decidedClient = makeFakeClient({
      inboxGet: vi.fn(async ({ id }: { id: string }) => ({
        ...makePendingInboxList()[0]!,
        id,
        status: 'executed' as const,
        canApprove: false,
        approveReason: 'not_pending' as const,
        canReject: false,
      })) as unknown as ManagerApprovalsClient['inbox']['get'],
    });
    const decidedOutcome = await loadManagerApprovalsFromServer({
      client: decidedClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(decidedOutcome.ok).toBe(true);
    if (decidedOutcome.ok) {
      const exp = decidedOutcome.value.expenses.find((e) => e.id === EXPENSE_2_ID);
      expect(exp?.pendingInboxProposal).toBeNull();
    }

    // Transient inbox.get failure degrades gracefully without dropping the card.
    const transientClient = makeFakeClient({
      inboxGet: vi.fn(async () => {
        throw Object.assign(new Error('timeout'), { status: 503, code: 'UNAVAILABLE' });
      }) as unknown as ManagerApprovalsClient['inbox']['get'],
    });
    const transientOutcome = await loadManagerApprovalsFromServer({
      client: transientClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(transientOutcome.ok).toBe(true);
    if (transientOutcome.ok) {
      const exp = transientOutcome.value.expenses.find((e) => e.id === EXPENSE_2_ID);
      expect(exp?.pendingInboxProposal?.canApprove).toBeNull();
      expect(exp?.pendingInboxProposal?.approveReason).toBeNull();
    }
  });
});

describe('Timesheets, Project Expenses, Automation actions & single-flight locks', () => {
  it('groups submitted timesheets by project + member with exact BigInt totals and validates rejection notes', async () => {
    const snap = makeCachedSnapshot({
      timesheets: [
        {
          id: ENTRY_1_ID,
          projectId: PROJECT_1_ID,
          projectName: 'Project Alpha',
          taskId: TASK_1_ID,
          taskTitle: 'Task 1',
          userId: USER_2_ID,
          userDisplayName: 'Lan Pham',
          startedAt: '2026-12-19T02:00:00.000Z',
          endedAt: '2026-12-19T04:00:00.000Z',
          durationMinutes: 120,
          billable: true,
          hourlyRate: '500000',
          billableAmount: '0.1',
          currency: 'USD',
          note: null,
          submittedAt: '2026-12-19T09:00:00.000Z',
          canApprove: true,
        },
        {
          id: ENTRY_2_ID,
          projectId: PROJECT_1_ID,
          projectName: 'Project Alpha',
          taskId: TASK_1_ID,
          taskTitle: 'Task 2',
          userId: USER_2_ID,
          userDisplayName: 'Lan Pham',
          startedAt: '2026-12-20T02:00:00.000Z',
          endedAt: '2026-12-20T03:00:00.000Z',
          durationMinutes: 60,
          billable: true,
          hourlyRate: '500000',
          billableAmount: '0.2',
          currency: 'USD',
          note: null,
          submittedAt: '2026-12-20T09:00:00.000Z',
          canApprove: true,
        },
      ],
    });
    const groups = groupSubmittedTimesheets(snap.timesheets);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.totalMinutes).toBe(180);
    expect(groups[0]?.billableTotal).toBe('0.3');

    expect(validateTimesheetRejectionNote('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(validateTimesheetRejectionNote('a'.repeat(MAX_TIMESHEET_REJECTION_NOTE_LEN + 1))).toEqual({
      ok: false,
      reason: 'too_long',
      max: MAX_TIMESHEET_REJECTION_NOTE_LEN,
    });
    expect(validateTimesheetRejectionNote('bad\u0007text')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(validateTimesheetRejectionNote('  Thiếu mô tả công việc  ')).toEqual({
      ok: true,
      value: 'Thiếu mô tả công việc',
    });

    const client = makeFakeClient();
    const crypto = counterCrypto();
    const invalidReject = await decideTimesheetsOnServer({
      client,
      crypto,
      entryIds: [ENTRY_1_ID],
      decision: 'reject_to_draft',
      note: '   ',
    });
    expect(invalidReject.ok).toBe(false);
    expect(client.projects.timesheet.batchApprove).not.toHaveBeenCalled();

    const approved = await decideTimesheetsOnServer({
      client,
      crypto,
      entryIds: [ENTRY_1_ID, ENTRY_2_ID],
      decision: 'approve',
    });
    expect(approved.ok).toBe(true);
    expect(client.projects.timesheet.batchApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        entryIds: [ENTRY_1_ID, ENTRY_2_ID],
        decision: 'approve',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );

    const rejected = await decideTimesheetsOnServer({
      client,
      crypto,
      entryIds: [ENTRY_1_ID],
      decision: 'reject_to_draft',
      note: 'Cần tách rõ giờ họp và giờ làm',
    });
    expect(rejected.ok).toBe(true);
    expect(client.projects.timesheet.batchApprove).toHaveBeenLastCalledWith(
      expect.objectContaining({
        entryIds: [ENTRY_1_ID],
        decision: 'reject_to_draft',
        note: 'Cần tách rõ giờ họp và giờ làm',
      }),
    );
  });

  it('proposes, resets, and approves/rejects Finance vouchers with biometric/MFA step-up', async () => {
    const client = makeFakeClient();
    const crypto = counterCrypto();

    expect(validateExchangeRateInput('25400.5')).toEqual({ ok: true, value: '25400.5' });
    expect(validateExchangeRateInput('0')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateExchangeRateInput('-100')).toEqual({ ok: false, reason: 'invalid' });

    const proposed = await proposeExpenseFinanceVoucherOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      expenseId: EXPENSE_1_ID,
      exchangeRate: '25400',
    });
    expect(proposed.ok).toBe(true);
    expect(client.projects.expenses.proposeFinanceVoucher).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        expenseId: EXPENSE_1_ID,
        mode: 'cash_voucher',
        exchangeRate: '25400',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );

    const reset = await resetExpenseRejectedProposalOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      expenseId: EXPENSE_2_ID,
    });
    expect(reset.ok).toBe(true);
    expect(client.projects.expenses.resetRejectedProposal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        expenseId: EXPENSE_2_ID,
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );

    const approveMock = vi.fn(async () => ({ id: PROPOSAL_VOUCHER_ID, status: 'approved' }));
    const rejectMock = vi.fn(async () => ({ id: PROPOSAL_VOUCHER_ID, status: 'rejected' }));
    const fullClient = {
      inbox: {
        approve: approveMock,
        reject: rejectMock,
      },
    } as unknown as LudyClient;
    const stepUp: StepUpGate = {
      confirm: vi.fn(async () => true),
      run: vi.fn(async (_prompt, action) => ({ ok: true as const, value: await action() })),
      reset: vi.fn(),
    };

    const approvedVoucher = await approveExpenseFinanceVoucherOnServer({
      client: fullClient,
      stepUp,
      crypto,
      proposalId: PROPOSAL_VOUCHER_ID,
      revision: 2,
      prompt: 'Xác thực duyệt chứng từ',
    });
    expect(approvedVoucher.ok).toBe(true);
    expect(stepUp.run).toHaveBeenCalledTimes(1);
    expect(approveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: PROPOSAL_VOUCHER_ID,
        revision: 2,
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );

    const rejectedVoucher = await rejectExpenseFinanceVoucherOnServer({
      client: fullClient,
      proposalId: PROPOSAL_VOUCHER_ID,
      reason: 'Thiếu hóa đơn VAT',
    });
    expect(rejectedVoucher.ok).toBe(true);
    expect(rejectMock).toHaveBeenCalledWith({
      id: PROPOSAL_VOUCHER_ID,
      reason: 'Thiếu hóa đơn VAT',
    });
  });

  it('classifies high-impact automation proposals, sanitizes payload summaries, enforces single-flight locks, and executes approve/reject', async () => {
    expect(automationProposalRequiresConfirmation('send_portal_reply')).toBe(true);
    expect(automationProposalRequiresConfirmation('bulk_edit')).toBe(true);
    expect(automationProposalRequiresConfirmation('create_milestone_invoice_draft')).toBe(true);
    expect(automationProposalRequiresConfirmation('change_committed_due_date')).toBe(true);
    expect(automationProposalRequiresConfirmation('triage_suggest')).toBe(false);
    expect(automationProposalRequiresConfirmation('summarize_thread')).toBe(false);

    const summary = summarizeAutomationPayload('bulk_edit', {
      summary: 'Cập nhật\u0007trạng thái',
      taskIds: ['a', 'b', 'c'],
    });
    expect(summary).toContain('Cập nhật trạng thái');
    expect(summary).toContain('3 tasks');
    expect(validateAutomationDecisionNote('ok')).toEqual({ ok: true, value: 'ok' });

    const lock = createManagerApprovalActionLock();
    expect(lock.tryAcquire('auto:1')).toBe(true);
    expect(lock.isBusy('auto:1')).toBe(true);
    expect(lock.tryAcquire('auto:1')).toBe(false);
    lock.release('auto:1');
    expect(lock.tryAcquire('auto:1')).toBe(true);

    const client = makeFakeClient();
    const crypto = counterCrypto();
    const approved = await approveAutomationProposalOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      proposalId: AUTO_PROPOSAL_1_ID,
      expectedUpdatedAt: '2026-12-20T07:00:00.000Z',
      decisionNote: 'Đã rà soát nội dung',
    });
    expect(approved.ok).toBe(true);
    expect(client.projects.automations.proposalApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        proposalId: AUTO_PROPOSAL_1_ID,
        expectedUpdatedAt: '2026-12-20T07:00:00.000Z',
        decisionNote: 'Đã rà soát nội dung',
        idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
      }),
    );

    // Omitting expectedUpdatedAt still works without adding an undefined key
    const approvedWithoutExpected = await approveAutomationProposalOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      proposalId: AUTO_PROPOSAL_2_ID,
    });
    expect(approvedWithoutExpected.ok).toBe(true);
    const secondCallArg = (client.projects.automations.proposalApprove as ReturnType<typeof vi.fn>).mock
      .calls[1]?.[0] as Record<string, unknown>;
    expect(secondCallArg).not.toHaveProperty('expectedUpdatedAt');

    // Stale automation proposal, kernel inbox conflict/eligibility, and handoff-locked time entry errors normalize accurately
    expect(
      normalizeManagerApprovalsError({ status: 409, code: 'PROJECT_AUTOMATION_PROPOSAL_STALE' }),
    ).toMatchObject({ ok: false, kind: 'conflict', code: 'PROJECT_AUTOMATION_PROPOSAL_STALE' });
    expect(
      normalizeManagerApprovalsError({ status: 409, code: 'TIME_ENTRY_HANDOFF_LOCKED' }),
    ).toMatchObject({ ok: false, kind: 'conflict', code: 'TIME_ENTRY_HANDOFF_LOCKED' });
    expect(normalizeManagerApprovalsError({ code: 'STALE_REVISION' })).toMatchObject({
      ok: false,
      kind: 'conflict',
      code: 'STALE_REVISION',
    });
    expect(normalizeManagerApprovalsError({ code: 'PROPOSAL_DECIDED' })).toMatchObject({
      ok: false,
      kind: 'conflict',
      code: 'PROPOSAL_DECIDED',
    });
    expect(normalizeManagerApprovalsError({ code: 'NOT_ELIGIBLE' })).toMatchObject({
      ok: false,
      kind: 'forbidden',
      code: 'NOT_ELIGIBLE',
    });

    const rejected = await rejectAutomationProposalOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      proposalId: AUTO_PROPOSAL_2_ID,
      decisionNote: 'Chưa cần đổi ưu tiên',
    });
    expect(rejected.ok).toBe(true);
    expect(client.projects.automations.proposalReject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        proposalId: AUTO_PROPOSAL_2_ID,
        decisionNote: 'Chưa cần đổi ưu tiên',
      }),
    );
  });
});

describe('Encrypted offline cache (scoping, UTF-8 chunking <= 1600 B, epoch guard, wipe)', () => {
  it('round-trips scoped manager snapshots, isolates tenants/users, rejects non-manager snapshots, and bounds UTF-8 chunks <= 1600 B', async () => {
    const store = memoryStore();
    const cache = createTeamworkManagerApprovalsCache(store);

    // Reject non-manager snapshot
    const rejectedNonManager = await cache.save({
      ...makeCachedSnapshot(),
      isManagerScoped: false as unknown as true,
    });
    expect(rejectedNonManager).toBe(false);
    expect(store.data.size).toBe(0);

    // Build large Vietnamese snapshot that requires multiple UTF-8 chunks
    const manyAutomations = Array.from({ length: 20 }, (_, i) => ({
      id: `01950000-0000-7000-8000-0000000c${i.toString(16).padStart(4, '0')}`,
      projectId: PROJECT_1_ID,
      projectName: 'Dự án triển khai khách hàng doanh nghiệp tại Việt Nam',
      taskId: TASK_1_ID,
      taskKey: `PRJ-${i + 1}`,
      taskTitle: `Đề xuất tự động hóa với nhiều dấu tiếng Việt số ${i + 1}`,
      ruleName: 'Quy tắc kiểm soát tiến độ',
      actionType: 'send_portal_reply',
      title: `Phản hồi khách hàng số ${i + 1}`,
      reason: 'Kiểm tra giới hạn tách mảnh UTF-8 nhỏ hơn hoặc bằng 1600 byte cho SecureStore',
      payloadSummary: 'Nội dung phản hồi khách hàng bằng tiếng Việt có đầy đủ dấu thanh để kiểm tra kích thước byte.',
      payloadFullText: null,
      payloadTruncated: false,
      tainted: true as const,
      expiresAt: null,
      createdAt: '2026-12-20T07:00:00.000Z',
      updatedAt: '2026-12-20T07:00:00.000Z',
    }));

    const saved = await cache.save(makeCachedSnapshot({ automations: manyAutomations }));
    expect(saved).toBe(true);

    // Every stored chunk must be <= 1600 UTF-8 bytes
    let chunkCount = 0;
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.managerApprovals.v1.')) {
        chunkCount += 1;
        expect(encoder.encode(value).length).toBeLessThanOrEqual(
          MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES,
        );
      }
    }
    expect(chunkCount).toBeGreaterThan(1);

    // Exact scope loads cleanly
    const loaded = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(loaded?.automations).toHaveLength(20);
    expect(loaded?.isManagerScoped).toBe(true);

    // Verified slug lookup works for matching orgSlug + userId and rejects mismatches
    const bySlug = await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID);
    expect(bySlug?.orgId).toBe(ORG_A_ID);
    expect(await cache.loadByVerifiedSlug(SERVER, 'other-org', USER_1_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();

    // Cross-org, cross-user, and cross-server reads return null
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID })).toBeNull();
    expect(
      await cache.load({ serverUrl: 'https://other.example.test', orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();
  });

  it('prevents stale in-flight save after clear() via monotonic epoch()', async () => {
    const store = memoryStore();
    const cache = createTeamworkManagerApprovalsCache(store);
    const startEpoch = cache.epoch();

    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(startEpoch);

    const staleSaved = await cache.save(makeCachedSnapshot(), { expectedEpoch: startEpoch });
    expect(staleSaved).toBe(false);
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID })).toBeNull();
  });

  it('cleans up previous failed staging chunks before overwriting STAGE_KEY so clear() leaves zero orphans', async () => {
    const inner = memoryStore();
    let failOnChunk1 = true;
    const flakyStore = {
      get: (key: string) => inner.get(key),
      remove: (key: string) => inner.remove(key),
      set: async (key: string, value: string) => {
        if (failOnChunk1 && key.endsWith('.1')) {
          throw new Error('simulated SecureStore write failure on chunk 1');
        }
        await inner.set(key, value);
      },
    };
    const cache = createTeamworkManagerApprovalsCache(flakyStore);

    const largeAutomations = Array.from({ length: 12 }, (_, i) => ({
      id: `01950000-0000-7000-8000-0000000e${i.toString(16).padStart(4, '0')}`,
      projectId: PROJECT_1_ID,
      projectName: 'Dự án kiểm tra dọn rác phân mảnh',
      taskId: TASK_1_ID,
      taskKey: `PRJ-${i + 1}`,
      taskTitle: `Đề xuất kiểm tra lỗi ghi phân mảnh số ${i + 1}`,
      ruleName: null,
      actionType: 'send_portal_reply',
      title: `Phản hồi số ${i + 1}`,
      reason: 'Kiểm tra dọn rác khi ghi thất bại hai lần liên tiếp',
      payloadSummary: 'Nội dung đủ dài để buộc phải chia thành ít nhất hai phân mảnh UTF-8 trong SecureStore.',
      payloadFullText: null,
      payloadTruncated: false,
      tainted: true as const,
      expiresAt: null,
      createdAt: '2026-12-20T07:00:00.000Z',
      updatedAt: '2026-12-20T07:00:00.000Z',
    }));

    // Two consecutive failed saves (each failing after writing chunk 0 under a different generation)
    await expect(
      cache.save(makeCachedSnapshot({ automations: largeAutomations })),
    ).rejects.toThrow('simulated SecureStore write failure on chunk 1');
    await expect(
      cache.save(makeCachedSnapshot({ automations: largeAutomations })),
    ).rejects.toThrow('simulated SecureStore write failure on chunk 1');

    failOnChunk1 = false;
    await cache.clear();
    expect(inner.data.size).toBe(0);
  });

  it('wipes teamworkManagerApprovalsCache in wipeLocalMobileData, disconnectDeviceAndWipe, App.tsx, and AccountPrivacyScreen.tsx', async () => {
    const clearTeamworkManagerApprovalsCache = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkManagerApprovalsCache,
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkManagerApprovalsCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({ ...deps, signOut: vi.fn(async () => undefined) });
    expect(clearTeamworkManagerApprovalsCache).toHaveBeenCalledTimes(2);

    const appSource = readFileSync(join(__dirname, '..', 'src', 'App.tsx'), 'utf8');
    expect(appSource).toContain('teamworkManagerApprovalsCache.clear()');
    expect(appSource).toContain('clearTeamworkManagerApprovalsCache');

    const privacySource = readFileSync(
      join(__dirname, '..', 'src', 'screens', 'account', 'AccountPrivacyScreen.tsx'),
      'utf8',
    );
    expect(privacySource).toContain('clearTeamworkManagerApprovalsCache');
  });
});

describe('i18n VI/EN parity and mobile guardrails for Manager Approvals Hub', () => {
  it('maintains exact VI/EN key and placeholder parity with zero em/en dashes or forbidden naming', () => {
    const managerKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter(
      (k) => k.startsWith('teamwork.managerApprovals.') || k.startsWith('teamwork.tabs.approvals'),
    );
    expect(managerKeys.length).toBeGreaterThan(30);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of managerKeys) {
      const viText = TEAMWORK_MESSAGES_VI[key as keyof typeof TEAMWORK_MESSAGES_VI];
      const enText = TEAMWORK_MESSAGES_EN[key as keyof typeof TEAMWORK_MESSAGES_EN];
      expect(viText.trim().length).toBeGreaterThan(0);
      expect(enText.trim().length).toBeGreaterThan(0);
      expect(viText).not.toMatch(/[\u2014\u2013]/);
      expect(enText).not.toMatch(/[\u2014\u2013]/);
      expect(viText.toLowerCase()).not.toContain('trợ lý');
      expect(enText.toLowerCase()).not.toContain('assistant');
      expect(viText).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);

      const viPlaceholders = (viText.match(placeholderRe) ?? []).sort();
      const enPlaceholders = (enText.match(placeholderRe) ?? []).sort();
      expect(viPlaceholders).toEqual(enPlaceholders);
    }
  });
});
