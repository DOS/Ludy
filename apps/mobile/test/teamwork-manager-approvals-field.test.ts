// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37B Slice 3 (#11784): Mobile Manager Approvals parity for
// Change Orders (Wave 33B), Subcontractor Work Orders (Wave 36A), and Cash Advances TK 141 (Wave 36C).
// Covers multi-project aggregation, filter chips, pure BigInt decimal-string money formatting,
// StepUpGate + session.stepUpMfa() recovery, idempotency keys, single-flight lock,
// offline read-only gating, version-safe encrypted cache, and VI/EN i18n invariants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LudyClient } from '@ludy/client';
import { describe, expect, it, vi } from 'vitest';
import { createStepUpGate, type StepUpGate } from '../src/auth/step-up.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  MAX_CACHED_APPROVAL_CHANGE_ORDERS,
  MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES,
  createTeamworkManagerApprovalsCache,
  sanitizeManagerApprovalsSnapshot,
  type CachedManagerApprovalCashAdvance,
  type CachedManagerApprovalChangeOrder,
  type CachedManagerApprovalWorkOrder,
} from '../src/screens/teamwork/manager-approvals-cache.ts';
import {
  MAX_APPROVAL_PROJECTS,
  MAX_CHANGE_ORDER_DECISION_NOTE_LEN,
  MAX_WORK_ORDER_DECISION_NOTE_LEN,
  acceptWorkOrderOnServer,
  applyChangeOrderOnServer,
  approveCashAdvanceFinanceVoucherOnServer,
  cashAdvanceHasOverspend,
  computeConvertedBookAmount,
  computeWorkOrderGrossPreview,
  countManagerApprovalItems,
  createManagerApprovalActionLock,
  decimalMoneyAmountsDiffer,
  formatSignedDaysDelta,
  formatSignedDecimalMoney,
  formatSignedHoursDelta,
  isManagerApprovalsReadOnly,
  isManagerApprovalStepUpError,
  loadManagerApprovalsFromServer,
  normalizeManagerApprovalsError,
  patchCashAdvanceInSnapshot,
  patchChangeOrderInSnapshot,
  proposeCashAdvanceFinanceOnServer,
  proposeCashAdvanceSettlementOnServer,
  recordChangeOrderDecisionOnServer,
  rejectCashAdvanceFinanceVoucherOnServer,
  removeCashAdvanceFromSnapshot,
  removeChangeOrderFromSnapshot,
  removeWorkOrderFromSnapshot,
  requestWorkOrderRevisionOnServer,
  resolveCashAdvanceBookCurrency,
  summarizeCashAdvancesByCurrency,
  summarizeChangeOrdersByCurrency,
  summarizeWorkOrdersByCurrency,
  validateCashAdvanceExchangeRateInput,
  validateChangeOrderDecisionNote,
  validateExchangeRateInput,
  validateWorkOrderRevisionNote,
  type ManagerApprovalsClient,
  type PendingInboxListApiResult,
  type ProjectAutomationProposalsListApiResult,
  type ProjectCashAdvancesListApiResult,
  type ProjectCashAdvancesLiveFinanceStatusApiResult,
  type ProjectChangeOrdersListApiResult,
  type ProjectExpensesListApiResult,
  type ProjectTimeSummaryApiResult,
  type ProjectWorkOrdersListApiResult,
  type ProjectsListResult,
} from '../src/screens/teamwork/manager-approvals-model.ts';
import { SERVER, counterCrypto, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const CO_APPROVED_ID = '01950000-0000-7000-8000-000000001101';
const CO_SENT_ID = '01950000-0000-7000-8000-000000001102';
const CO_DRAFT_ID = '01950000-0000-7000-8000-000000001103';
const CO_APPLIED_ID = '01950000-0000-7000-8000-000000001104';
const WO_SUBMITTED_ID = '01950000-0000-7000-8000-000000001201';
const WO_SENT_ID = '01950000-0000-7000-8000-000000001202';
const CA_UNBRIDGED_ID = '01950000-0000-7000-8000-000000001301';
const CA_ADV_PENDING_ID = '01950000-0000-7000-8000-000000001302';
const CA_SETTLE_READY_ID = '01950000-0000-7000-8000-000000001303';
const CA_SETTLE_PENDING_ID = '01950000-0000-7000-8000-000000001304';
const CA_DONE_ID = '01950000-0000-7000-8000-000000001305';
const CA_REJECTED_WITH_ID = '01950000-0000-7000-8000-000000001306';
const CA_DRAFT_NOT_OPEN_ID = '01950000-0000-7000-8000-000000001307';
const PARTY_1_ID = '01950000-0000-7000-8000-000000001399';
const FIN_ADV_ID = '01950000-0000-7000-8000-000000001401';
const PROP_ADV_ID = '01950000-0000-7000-8000-000000001501';
const PROP_SETTLE_ID = '01950000-0000-7000-8000-000000001502';
const PROP_REJECTED_ID = '01950000-0000-7000-8000-000000001503';
const CLAIM_ID = '01950000-0000-7000-8000-000000001601';
const SETTLEMENT_ID = '01950000-0000-7000-8000-000000001602';

const encoder = new TextEncoder();

function makeMarginSummary() {
  return {
    currency: 'VND' as const,
    defaultHourlyCostRate: null,
    budgetAmount: null,
    laborMinutesTotal: 0,
    laborHoursTotal: '0.00',
    laborCostAmount: '0.0000',
    expenseTotalAmount: '0.0000',
    billableExpenseAmount: '0.0000',
    unbilledExpenseAmount: '0.0000',
    expenseCount: 0,
    totalActualCostAmount: '0.0000',
    grossMarginAmount: '0.0000',
    grossMarginPct: null,
    costBurnPct: null,
    costAlertTier: 'none' as const,
    marginStatus: 'none' as const,
    weeklyBurnRateAmount: '0.0000',
    estimatedRunwayWeeks: null,
    hasCostData: false,
  };
}

function makeEmptyTimeSummary(projectId: string): ProjectTimeSummaryApiResult {
  return {
    projectId,
    timeZone: 'Asia/Ho_Chi_Minh',
    canWrite: true,
    canManageProject: true,
    activeTimer: null,
    totals: {
      entryCount: 0,
      totalMinutes: 0,
      billableMinutes: 0,
      nonBillableMinutes: 0,
      totalHours: '0.00',
      billableHours: '0.00',
      nonBillableHours: '0.00',
      billableAmount: '0.00',
      unbilledBillableMinutes: 0,
      unbilledBillableAmount: '0.00',
    },
    byTask: [],
    byMember: [],
    totalEntries: 0,
    hasMore: false,
    projectCurrency: 'VND',
    entries: [],
  };
}

function makeEmptyExpenses(projectId: string): ProjectExpensesListApiResult {
  return {
    projectId,
    projectCurrency: 'VND',
    defaultHourlyCostRate: null,
    totalCount: 0,
    hasMore: false,
    canManageProject: true,
    canWrite: true,
    marginSummary: makeMarginSummary(),
    expenses: [],
  };
}

function makeEmptyAutomations(projectId: string): ProjectAutomationProposalsListApiResult {
  return { projectId, proposals: [] };
}

function makeChangeOrdersList(
  projectId: string,
  moneyVisible = true,
): ProjectChangeOrdersListApiResult {
  return {
    currency: 'VND',
    moneyVisible,
    totals: {
      totalCount: 4,
      draftCount: 1,
      sentCount: 1,
      approvedCount: 1,
      declinedCount: 0,
      appliedCount: 1,
      cancelledCount: 0,
      pendingAmountDelta: '12500000',
      approvedAmountDelta: '25000000',
      appliedAmountDelta: '5000000',
      netApprovedAmountDelta: '30000000',
      appliedHoursDeltaMinutes: 120,
      appliedScheduleDeltaDays: 3,
    },
    items: [
      {
        id: CO_DRAFT_ID,
        projectId,
        seqNo: 3,
        code: 'CO-003',
        title: 'Giảm hạng mục thiết kế phụ',
        description: 'Khách đề nghị bỏ hạng mục phụ',
        amountDelta: '-3500000',
        currency: 'VND',
        hoursDeltaMinutes: -120,
        scheduleDeltaDays: -2,
        status: 'draft',
        portalLinkId: null,
        approvedVia: null,
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: null,
        decidedByUserId: null,
        decidedAt: null,
        appliedMilestoneId: null,
        appliedBy: null,
        appliedAt: null,
        tainted: false,
        createdBy: USER_1_ID,
        createdAt: '2026-12-20T01:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      },
      {
        id: CO_SENT_ID,
        projectId,
        seqNo: 2,
        code: 'CO-002',
        title: 'Bổ sung tích hợp cổng thanh toán',
        description: 'Thêm QR động',
        amountDelta: '12500000',
        currency: 'VND',
        hoursDeltaMinutes: 960,
        scheduleDeltaDays: 5,
        status: 'sent',
        portalLinkId: null,
        approvedVia: null,
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: null,
        decidedByUserId: null,
        decidedAt: null,
        appliedMilestoneId: null,
        appliedBy: null,
        appliedAt: null,
        tainted: true,
        createdBy: USER_1_ID,
        createdAt: '2026-12-19T01:00:00.000Z',
        updatedAt: '2026-12-20T08:00:00.000Z',
      },
      {
        id: CO_APPROVED_ID,
        projectId,
        seqNo: 1,
        code: 'CO-001',
        title: 'Nâng cấp gói thi công giai đoạn 2',
        description: 'Khách đã duyệt trên cổng',
        amountDelta: '25000000',
        currency: 'VND',
        hoursDeltaMinutes: 1800,
        scheduleDeltaDays: 10,
        status: 'approved',
        portalLinkId: null,
        approvedVia: 'portal',
        esignEnvelopeId: null,
        decisionNote: 'Đồng ý triển khai ngay',
        decidedByName: 'Nguyen Van A',
        decidedByUserId: null,
        decidedAt: '2026-12-20T07:00:00.000Z',
        appliedMilestoneId: null,
        appliedBy: null,
        appliedAt: null,
        tainted: false,
        createdBy: USER_1_ID,
        createdAt: '2026-12-18T01:00:00.000Z',
        updatedAt: '2026-12-20T07:30:00.000Z',
      },
      {
        id: CO_APPLIED_ID,
        projectId,
        seqNo: 4,
        code: 'CO-004',
        title: 'Phụ lục đã áp dụng trước đó',
        description: null,
        amountDelta: '5000000',
        currency: 'VND',
        hoursDeltaMinutes: 0,
        scheduleDeltaDays: 0,
        status: 'applied',
        portalLinkId: null,
        approvedVia: 'internal',
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: 'Minh Tran',
        decidedByUserId: USER_1_ID,
        decidedAt: '2026-12-15T00:00:00.000Z',
        appliedMilestoneId: null,
        appliedBy: USER_1_ID,
        appliedAt: '2026-12-16T00:00:00.000Z',
        tainted: false,
        createdBy: USER_1_ID,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
    ],
  };
}

function makeWorkOrdersList(projectId: string): ProjectWorkOrdersListApiResult {
  return {
    projectId,
    total: 2,
    financeEnabled: true,
    summary: {
      totalCount: 2,
      openCount: 1,
      submittedCount: 1,
      acceptedCount: 0,
      agreedTotalByCurrency: { VND: '8000000' },
      acceptedTotalByCurrency: {},
    },
    items: [
      {
        id: WO_SUBMITTED_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        vendorPartyId: null,
        vendorName: 'Tran Minh Duc',
        vendorKind: 'person',
        vendorContact: '0909123456',
        vendorTaxCode: null,
        title: 'Thi công lắp đặt hệ thống đèn',
        scopeMd: 'Lắp đặt hoàn thiện khu A',
        agreedAmount: '5000000',
        currency: 'VND',
        vatRate: 'KCT',
        dueOn: '2026-12-22',
        status: 'submitted',
        acceptedAmount: null,
        acceptedVatAmount: null,
        acceptedAt: null,
        acceptedBy: null,
        expenseId: null,
        financeProposalId: null,
        payableStatus: 'none',
        hasActiveLink: true,
        linkExpiresAt: '2027-01-15T00:00:00.000Z',
        linkRevokedAt: null,
        latestRoundNo: 2,
        latestClaimedAmount: '5200000',
        pitReminderRequired: true,
        createdBy: USER_1_ID,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-20T10:00:00.000Z',
      },
      {
        id: WO_SENT_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        vendorPartyId: null,
        vendorName: 'Công ty TNHH Điện Việt',
        vendorKind: 'company',
        vendorContact: null,
        vendorTaxCode: '0312345678',
        title: 'Đang chờ nhà thầu nộp',
        scopeMd: null,
        agreedAmount: '3000000',
        currency: 'VND',
        vatRate: '8%',
        dueOn: '2026-12-25',
        status: 'sent',
        acceptedAmount: null,
        acceptedVatAmount: null,
        acceptedAt: null,
        acceptedBy: null,
        expenseId: null,
        financeProposalId: null,
        payableStatus: 'none',
        hasActiveLink: true,
        linkExpiresAt: '2027-01-15T00:00:00.000Z',
        linkRevokedAt: null,
        latestRoundNo: 0,
        latestClaimedAmount: null,
        pitReminderRequired: false,
        createdBy: USER_1_ID,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-19T10:00:00.000Z',
      },
    ],
  };
}

function makeCashAdvancesList(projectId: string): ProjectCashAdvancesListApiResult {
  return {
    projectId,
    projectCurrency: 'VND',
    totalCount: 5,
    hasMore: false,
    linkedExpenseIds: [],
    canManageProject: true,
    canWrite: true,
    marginSummary: makeMarginSummary(),
    summary: {
      totalAdvancedAmount: '25000000.0000',
      totalSettledExpenseAmount: '7000000.0000',
      totalReturnedCashAmount: '0.0000',
      totalOverspendAmount: '0.0000',
      openAdvanceAmount: '18000000.0000',
      openAdvanceCount: 4,
      overdueOpenCount: 1,
    },
    items: [
      {
        id: CA_UNBRIDGED_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: PARTY_1_ID,
        recipientName: 'Lan Pham',
        advanceDate: '2026-12-19',
        dueDate: '2026-12-26',
        amount: '5000000.0000',
        settledExpenseAmount: '0.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '5000000.0000',
        currency: 'VND',
        purpose: 'Tạm ứng mua vật tư hiện trường',
        note: null,
        status: 'open',
        isOverdue: false,
        financeAdvanceId: null,
        financeAdvanceProposalId: null,
        settlementCount: 0,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-19T02:00:00.000Z',
        updatedAt: '2026-12-19T02:00:00.000Z',
      },
      {
        id: CA_ADV_PENDING_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: null,
        recipientName: 'Hung Le',
        advanceDate: '2026-12-15',
        dueDate: '2026-12-18',
        amount: '8000000.0000',
        settledExpenseAmount: '0.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '8000000.0000',
        currency: 'VND',
        purpose: 'Tạm ứng công tác Đà Nẵng',
        note: null,
        status: 'open',
        isOverdue: true,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: PROP_ADV_ID,
        settlementCount: 0,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-15T02:00:00.000Z',
        updatedAt: '2026-12-18T02:00:00.000Z',
      },
      {
        id: CA_SETTLE_READY_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: null,
        recipientName: 'Mai Nguyen',
        advanceDate: '2026-12-17',
        dueDate: '2026-12-24',
        amount: '6000000.0000',
        settledExpenseAmount: '4000000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '2000000.0000',
        currency: 'VND',
        purpose: 'Tạm ứng thuê thiết bị sự kiện',
        note: null,
        status: 'partially_settled',
        isOverdue: false,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: null,
        settlementCount: 2,
        unbridgedReceiptCount: 2,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-17T02:00:00.000Z',
        updatedAt: '2026-12-20T03:00:00.000Z',
      },
      {
        id: CA_SETTLE_PENDING_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: null,
        recipientName: 'Tuan Vo',
        advanceDate: '2026-12-16',
        dueDate: '2026-12-23',
        amount: '3000000.0000',
        settledExpenseAmount: '3000000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '0.0000',
        currency: 'VND',
        purpose: 'Hoàn ứng mua linh kiện',
        note: null,
        status: 'settled',
        isOverdue: false,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: null,
        settlementCount: 1,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-16T02:00:00.000Z',
        updatedAt: '2026-12-20T04:00:00.000Z',
      },
      {
        id: CA_DONE_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: PARTY_1_ID,
        recipientName: 'An Tran',
        advanceDate: '2026-12-05',
        dueDate: '2026-12-12',
        amount: '3000000.0000',
        settledExpenseAmount: '3000000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '0.0000',
        currency: 'VND',
        purpose: 'Đã hoàn tất toàn bộ',
        note: null,
        status: 'settled',
        isOverdue: false,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: null,
        settlementCount: 1,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-05T02:00:00.000Z',
        updatedAt: '2026-12-12T04:00:00.000Z',
      },
      {
        id: CA_REJECTED_WITH_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: PARTY_1_ID,
        recipientName: 'Binh Hoang',
        advanceDate: '2026-12-14',
        dueDate: '2026-12-28',
        amount: '4000000.0000',
        settledExpenseAmount: '1000000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '3000000.0000',
        currency: 'VND',
        purpose: 'Tạm ứng bị kế toán từ chối',
        note: null,
        status: 'partially_settled',
        isOverdue: false,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: PROP_REJECTED_ID,
        settlementCount: 1,
        unbridgedReceiptCount: 1,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-14T02:00:00.000Z',
        updatedAt: '2026-12-19T04:00:00.000Z',
      },
      {
        id: CA_DRAFT_NOT_OPEN_ID,
        projectId,
        taskId: null,
        milestoneId: null,
        budgetLineId: null,
        recipientUserId: USER_2_ID,
        recipientPartyId: PARTY_1_ID,
        recipientName: 'Chi Dang',
        advanceDate: '2026-12-13',
        dueDate: '2026-12-29',
        amount: '2000000.0000',
        settledExpenseAmount: '500000.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '1500000.0000',
        currency: 'VND',
        purpose: 'Tạm ứng chưa giải ngân (draft)',
        note: null,
        status: 'partially_settled',
        isOverdue: false,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceProposalId: null,
        settlementCount: 1,
        unbridgedReceiptCount: 1,
        unbridgedCashReturnCount: 0,
        createdBy: USER_1_ID,
        createdByDisplayName: 'Minh Tran',
        canManage: true,
        createdAt: '2026-12-13T02:00:00.000Z',
        updatedAt: '2026-12-18T04:00:00.000Z',
      },
    ],
  };
}

function makeCashAdvancesLiveStatus(projectId: string): ProjectCashAdvancesLiveFinanceStatusApiResult {
  return {
    projectId,
    financeEnabled: true,
    items: [
      {
        advanceId: CA_UNBRIDGED_ID,
        financeAdvanceId: null,
        financeAdvanceStatus: null,
        financeAdvanceAmount: null,
        financeAdvanceSettledAmount: null,
        financeAdvanceRemainingAmount: null,
        financeAdvanceCurrency: null,
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: null,
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
      {
        advanceId: CA_ADV_PENDING_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'pending_approval',
        financeAdvanceAmount: '8000000',
        financeAdvanceSettledAmount: '0',
        financeAdvanceRemainingAmount: '8000000',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: PROP_ADV_ID,
        financeAdvanceProposalStatus: 'pending',
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
      {
        advanceId: CA_SETTLE_READY_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'disbursed',
        financeAdvanceAmount: '6000000',
        financeAdvanceSettledAmount: '0',
        financeAdvanceRemainingAmount: '6000000',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: 'executed',
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
      {
        advanceId: CA_SETTLE_PENDING_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'partially_settled',
        financeAdvanceAmount: '3000000',
        financeAdvanceSettledAmount: '0',
        financeAdvanceRemainingAmount: '3000000',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: 'executed',
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [
          {
            settlementId: SETTLEMENT_ID,
            financeClaimId: CLAIM_ID,
            financeClaimStatus: 'pending_approval',
            financeClaimProposalId: PROP_SETTLE_ID,
            financeClaimProposalStatus: 'pending',
            financeClaimDecisionNote: null,
            settlementJournalEntryId: null,
            deltaVoucherId: null,
          },
        ],
      },
      {
        advanceId: CA_DONE_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'settled',
        financeAdvanceAmount: '3000000',
        financeAdvanceSettledAmount: '3000000',
        financeAdvanceRemainingAmount: '0',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: 'executed',
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
      {
        advanceId: CA_REJECTED_WITH_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'cancelled',
        financeAdvanceAmount: '4000000',
        financeAdvanceSettledAmount: '0',
        financeAdvanceRemainingAmount: '4000000',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: PROP_REJECTED_ID,
        financeAdvanceProposalStatus: 'rejected',
        financeAdvanceDecisionNote: 'Thiếu duyệt dự toán trước khi chi',
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
      {
        advanceId: CA_DRAFT_NOT_OPEN_ID,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'draft',
        financeAdvanceAmount: '2000000',
        financeAdvanceSettledAmount: '0',
        financeAdvanceRemainingAmount: '2000000',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: null,
        financeAdvanceDecisionNote: null,
        financePayoutVoucherId: null,
        financePayoutJournalEntryId: null,
        settlementClaims: [],
      },
    ],
  };
}

function makeInboxPendingVouchers(): PendingInboxListApiResult {
  const base = {
    status: 'pending' as const,
    direction: null,
    sellerName: null,
    buyerName: null,
    legalEntityId: null,
    issueDate: '2026-12-20',
    failedChecks: 0,
    warnChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    signatureStatus: null,
    duplicateOf: null,
    createdAt: '2026-12-20T02:00:00.000Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: false,
    expiredAfterDays: null,
    voided: false,
  };
  return [
    {
      ...base,
      id: PROP_ADV_ID,
      kind: 'finance.employee_advance',
      title: 'Phiếu chi tạm ứng TK 141: Hung Le',
      revision: 3,
      total: '8000000',
    },
    {
      ...base,
      id: PROP_SETTLE_ID,
      kind: 'finance.expense_claim',
      title: 'Quyết toán hoàn ứng TK 141: Tuan Vo',
      revision: 1,
      total: '3000000',
    },
  ];
}

function makeFieldClient(overrides?: {
  projects?: ProjectsListResult['projects'];
  changeOrdersList?: NonNullable<ManagerApprovalsClient['projects']['changeOrders']>['list'];
  changeOrdersDecide?: NonNullable<
    ManagerApprovalsClient['projects']['changeOrders']
  >['recordInternalDecision'];
  changeOrdersApply?: NonNullable<ManagerApprovalsClient['projects']['changeOrders']>['apply'];
  workOrdersList?: NonNullable<ManagerApprovalsClient['projects']['workOrders']>['list'];
  workOrdersAccept?: NonNullable<ManagerApprovalsClient['projects']['workOrders']>['accept'];
  workOrdersRequestRevision?: NonNullable<
    ManagerApprovalsClient['projects']['workOrders']
  >['requestRevision'];
  cashAdvancesList?: NonNullable<ManagerApprovalsClient['projects']['cashAdvances']>['list'];
  cashAdvancesLive?: NonNullable<
    ManagerApprovalsClient['projects']['cashAdvances']
  >['liveFinanceStatus'];
  cashAdvancesProposeAdvance?: NonNullable<
    ManagerApprovalsClient['projects']['cashAdvances']
  >['proposeFinanceAdvance'];
  cashAdvancesProposeSettlement?: NonNullable<
    ManagerApprovalsClient['projects']['cashAdvances']
  >['proposeFinanceSettlement'];
  inboxList?: ManagerApprovalsClient['inbox']['list'];
  inboxGet?: ManagerApprovalsClient['inbox']['get'];
  orgBaseCurrency?: 'VND' | 'USD' | 'EUR' | null;
}): ManagerApprovalsClient {
  const defaultProjects: ProjectsListResult['projects'] = overrides?.projects ?? [
    {
      id: PROJECT_1_ID,
      name: 'Thi công showroom Q4',
      description: null,
      ownerUserId: USER_1_ID,
      ownerName: 'Minh Tran',
      status: 'active',
      visibility: 'org',
      costAlertTier: 'none',
      targetOn: '2026-12-31',
      healthStatus: 'on_track',
      memberCount: 5,
      openTaskCount: 8,
      doneTaskCount: 4,
      canManage: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ];

  return {
    projects: {
      list: vi.fn(async () => ({
        projects: defaultProjects,
        canWrite: true,
        truncated: false,
      })) as unknown as ManagerApprovalsClient['projects']['list'],
      timeSummary: vi.fn(async ({ projectId }) =>
        makeEmptyTimeSummary(projectId),
      ) as unknown as ManagerApprovalsClient['projects']['timeSummary'],
      timesheet: {
        batchApprove: vi.fn() as unknown as ManagerApprovalsClient['projects']['timesheet']['batchApprove'],
      },
      expenses: {
        list: vi.fn(async ({ projectId }) =>
          makeEmptyExpenses(projectId),
        ) as unknown as ManagerApprovalsClient['projects']['expenses']['list'],
        liveFinanceStatus: vi.fn(async ({ projectId }) => ({
          projectId,
          financeEnabled: true,
          items: [],
        })) as unknown as ManagerApprovalsClient['projects']['expenses']['liveFinanceStatus'],
        proposeFinanceVoucher: vi.fn() as unknown as ManagerApprovalsClient['projects']['expenses']['proposeFinanceVoucher'],
        resetRejectedProposal: vi.fn() as unknown as ManagerApprovalsClient['projects']['expenses']['resetRejectedProposal'],
      },
      automations: {
        proposalsList: vi.fn(async ({ projectId }) =>
          makeEmptyAutomations(projectId),
        ) as unknown as ManagerApprovalsClient['projects']['automations']['proposalsList'],
        proposalApprove: vi.fn() as unknown as ManagerApprovalsClient['projects']['automations']['proposalApprove'],
        proposalReject: vi.fn() as unknown as ManagerApprovalsClient['projects']['automations']['proposalReject'],
      },
      changeOrders: {
        list:
          overrides?.changeOrdersList ??
          (vi.fn(async ({ projectId }) =>
            makeChangeOrdersList(projectId),
          ) as unknown as NonNullable<ManagerApprovalsClient['projects']['changeOrders']>['list']),
        recordInternalDecision:
          overrides?.changeOrdersDecide ??
          (vi.fn(async ({ projectId, decision }) => ({
            changeOrder: {
              ...makeChangeOrdersList(projectId).items[1]!,
              status: decision,
              approvedVia: 'internal' as const,
            },
          })) as unknown as NonNullable<
            ManagerApprovalsClient['projects']['changeOrders']
          >['recordInternalDecision']),
        apply:
          overrides?.changeOrdersApply ??
          (vi.fn(async ({ projectId }) => ({
            changeOrder: {
              ...makeChangeOrdersList(projectId).items[2]!,
              status: 'applied' as const,
            },
            projectBudgetAmount: '125000000.00',
            projectBudgetHours: '130.00',
            projectTargetOn: '2027-01-10',
            appliedMilestoneId: null,
            appliedBudgetLineId: null,
          })) as unknown as NonNullable<ManagerApprovalsClient['projects']['changeOrders']>['apply']),
      },
      workOrders: {
        list:
          overrides?.workOrdersList ??
          (vi.fn(async ({ projectId }) =>
            makeWorkOrdersList(projectId),
          ) as unknown as NonNullable<ManagerApprovalsClient['projects']['workOrders']>['list']),
        accept:
          overrides?.workOrdersAccept ??
          (vi.fn(async ({ projectId }) => ({
            workOrder: {
              ...makeWorkOrdersList(projectId).items[0]!,
              status: 'accepted' as const,
            },
            expenseId: '01950000-0000-7000-8000-000000009901',
            netAmount: '5200000',
            vatAmount: '0',
            grossTotal: '5200000',
            financeProposalId: PROP_ADV_ID,
            payableStatus: 'proposal_pending' as const,
            financeFallbackReason: null,
            pitReminderRequired: true,
          })) as unknown as NonNullable<ManagerApprovalsClient['projects']['workOrders']>['accept']),
        requestRevision:
          overrides?.workOrdersRequestRevision ??
          (vi.fn(async ({ projectId }) => ({
            workOrder: {
              ...makeWorkOrdersList(projectId).items[0]!,
              status: 'revision_requested' as const,
            },
          })) as unknown as NonNullable<
            ManagerApprovalsClient['projects']['workOrders']
          >['requestRevision']),
      },
      cashAdvances: {
        list:
          overrides?.cashAdvancesList ??
          (vi.fn(async ({ projectId }) =>
            makeCashAdvancesList(projectId),
          ) as unknown as NonNullable<ManagerApprovalsClient['projects']['cashAdvances']>['list']),
        liveFinanceStatus:
          overrides?.cashAdvancesLive ??
          (vi.fn(async ({ projectId }) =>
            makeCashAdvancesLiveStatus(projectId),
          ) as unknown as NonNullable<
            ManagerApprovalsClient['projects']['cashAdvances']
          >['liveFinanceStatus']),
        proposeFinanceAdvance:
          overrides?.cashAdvancesProposeAdvance ??
          (vi.fn(async ({ projectId }) => ({
            advance: makeCashAdvancesList(projectId).items[0]!,
            financeAdvanceId: FIN_ADV_ID,
            proposalId: PROP_ADV_ID,
            bookAmount: '5000000',
            bookCurrency: 'VND' as const,
            exchangeRate: null,
            marginSummary: makeMarginSummary(),
          })) as unknown as NonNullable<
            ManagerApprovalsClient['projects']['cashAdvances']
          >['proposeFinanceAdvance']),
        proposeFinanceSettlement:
          overrides?.cashAdvancesProposeSettlement ??
          (vi.fn(async ({ projectId }) => ({
            advance: makeCashAdvancesList(projectId).items[2]!,
            settlements: [],
            claimId: CLAIM_ID,
            proposalId: PROP_SETTLE_ID,
            bookAmount: '4000000',
            bookCurrency: 'VND' as const,
            exchangeRate: null,
            marginSummary: makeMarginSummary(),
          })) as unknown as NonNullable<
            ManagerApprovalsClient['projects']['cashAdvances']
          >['proposeFinanceSettlement']),
      },
    },
    inbox: {
      list:
        overrides?.inboxList ??
        (vi.fn(async () => makeInboxPendingVouchers()) as unknown as ManagerApprovalsClient['inbox']['list']),
      ...(overrides?.inboxGet ? { get: overrides.inboxGet } : {}),
    },
    ...(overrides?.orgBaseCurrency !== null
      ? {
          org: {
            get: vi.fn(async () => ({
              orgId: ORG_A_ID,
              slug: 'acme-co',
              name: 'Acme Co',
              baseCurrency: overrides?.orgBaseCurrency ?? 'VND',
            })) as unknown as NonNullable<ManagerApprovalsClient['org']>['get'],
          },
        }
      : {}),
  };
}

describe('Wave 37B Slice 3: multi-project aggregation for change orders, work orders, cash advances', () => {
  it('aggregates, filters, sorts, and pre-checks Finance voucher eligibility cleanly', async () => {
    const inboxGet = vi.fn(async ({ id }: { id: string }) => ({
      id,
      kind: id === PROP_ADV_ID ? 'finance.employee_advance' : 'finance.expense_claim',
      status: 'pending',
      title: id === PROP_ADV_ID ? 'Phiếu chi tạm ứng TK 141: Hung Le' : 'Quyết toán hoàn ứng TK 141: Tuan Vo',
      revision: id === PROP_ADV_ID ? 3 : 1,
      total: id === PROP_ADV_ID ? '8000000' : '3000000',
      canApprove: id !== PROP_ADV_ID,
      approveReason: id === PROP_ADV_ID ? ('four_eyes' as const) : ('ok' as const),
      canReject: true,
    })) as unknown as NonNullable<ManagerApprovalsClient['inbox']['get']>;

    const client = makeFieldClient({ inboxGet });
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'admin',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      now: 1_760_000_000_000,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.partial).toBe(false);

    // Change Orders: excludes applied, sorts approved -> sent -> draft
    expect(outcome.value.changeOrders.map((co) => co.id)).toEqual([
      CO_APPROVED_ID,
      CO_SENT_ID,
      CO_DRAFT_ID,
    ]);
    expect(outcome.value.changeOrders[0]?.amountDelta).toBe('25000000');

    // Work Orders: filters strictly to status === 'submitted'
    expect(outcome.value.workOrders.map((wo) => wo.id)).toEqual([WO_SUBMITTED_ID]);
    expect(outcome.value.workOrders[0]?.latestClaimedAmount).toBe('5200000');
    expect(outcome.value.workOrders[0]?.pitReminderRequired).toBe(true);

    // Cash Advances: excludes settled CA_DONE_ID and draft-not-open CA_DRAFT_NOT_OPEN_ID,
    // classifies rejected advance with non-null financeAdvanceId + receipts as advance_rejected (NOT settlement_ready),
    // sorts overdue first, and attaches pending inbox proposals with four-eyes pre-check.
    expect(outcome.value.cashAdvances.map((ca) => ca.id)).toEqual([
      CA_ADV_PENDING_ID,
      CA_UNBRIDGED_ID,
      CA_SETTLE_READY_ID,
      CA_SETTLE_PENDING_ID,
      CA_REJECTED_WITH_ID,
    ]);
    const rejectedAdv = outcome.value.cashAdvances.find((ca) => ca.id === CA_REJECTED_WITH_ID);
    expect(rejectedAdv?.financeStage).toBe('advance_rejected');
    expect(rejectedAdv?.financeAdvanceId).toBe(FIN_ADV_ID);
    const advPending = outcome.value.cashAdvances.find((ca) => ca.id === CA_ADV_PENDING_ID);
    expect(advPending?.financeStage).toBe('advance_pending');
    expect(advPending?.pendingInboxProposal).toEqual({
      id: PROP_ADV_ID,
      revision: 3,
      title: 'Phiếu chi tạm ứng TK 141: Hung Le',
      total: '8000000',
      status: 'pending',
      canApprove: false,
      approveReason: 'four_eyes',
      canReject: true,
    });
    const settlePending = outcome.value.cashAdvances.find((ca) => ca.id === CA_SETTLE_PENDING_ID);
    expect(settlePending?.financeStage).toBe('settlement_pending');
    expect(settlePending?.pendingInboxProposal?.canApprove).toBe(true);

    const counts = countManagerApprovalItems(outcome.value);
    expect(counts).toEqual({
      total: 9,
      timesheets: 0,
      expenses: 0,
      automations: 0,
      changeOrders: 3,
      workOrders: 1,
      cashAdvances: 5,
    });
  });

  it('respects moneyVisible: false on change orders and escalates STEP_UP_REQUIRED immediately', async () => {
    const hiddenClient = makeFieldClient({
      changeOrdersList: vi.fn(async ({ projectId }) =>
        makeChangeOrdersList(projectId, false),
      ) as unknown as NonNullable<ManagerApprovalsClient['projects']['changeOrders']>['list'],
    });
    const hiddenOutcome = await loadManagerApprovalsFromServer({
      client: hiddenClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(hiddenOutcome.ok).toBe(true);
    if (hiddenOutcome.ok) {
      expect(hiddenOutcome.value.changeOrders.every((co) => co.amountDelta === null)).toBe(true);
    }

    const stepUpClient = makeFieldClient({
      workOrdersList: vi.fn(async () => {
        throw Object.assign(new Error('step up'), { status: 403, code: 'STEP_UP_REQUIRED' });
      }) as unknown as NonNullable<ManagerApprovalsClient['projects']['workOrders']>['list'],
    });
    const stepUpOutcome = await loadManagerApprovalsFromServer({
      client: stepUpClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(stepUpOutcome).toMatchObject({ ok: false, kind: 'mfa', code: 'STEP_UP_REQUIRED' });
  });

  it('bounds multi-project fan-out to MAX_APPROVAL_PROJECTS and blocks non-managers', async () => {
    const manyProjects = Array.from({ length: MAX_APPROVAL_PROJECTS + 3 }, (_, idx) => ({
      id: `01950000-0000-7000-8000-00000005${idx.toString(16).padStart(4, '0')}`,
      name: `Dự án ${idx + 1}`,
      description: null,
      ownerUserId: USER_1_ID,
      ownerName: 'Minh Tran',
      status: 'active' as const,
      visibility: 'org' as const,
      costAlertTier: 'none' as const,
      targetOn: null,
      healthStatus: 'on_track' as const,
      memberCount: 3,
      openTaskCount: 1,
      doneTaskCount: 1,
      canManage: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }));
    const client = makeFieldClient({ projects: manyProjects });
    const outcome = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.projects).toHaveLength(MAX_APPROVAL_PROJECTS);
      expect(outcome.value.truncated).toBe(true);
      expect(outcome.value.totalManageableProjects).toBe(MAX_APPROVAL_PROJECTS + 3);
    }

    const viewerOutcome = await loadManagerApprovalsFromServer({
      client,
      role: 'viewer',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_2_ID,
    });
    expect(viewerOutcome).toMatchObject({ ok: false, kind: 'forbidden' });
  });

  it('loads org baseCurrency for USD-book orgs and classifies prior rejected settlement claims as settlement_rejected', async () => {
    const usdList = makeCashAdvancesList(PROJECT_1_ID);
    const usdUnbridged = {
      ...usdList.items[0]!,
      id: CA_UNBRIDGED_ID,
      currency: 'USD' as const,
      amount: '500.0000',
      openRemainingAmount: '500.0000',
    };
    const vndUnbridged = {
      ...usdList.items[0]!,
      id: '01950000-0000-7000-8000-000000001398',
      currency: 'VND' as const,
      amount: '5000000.0000',
      openRemainingAmount: '5000000.0000',
    };
    const priorRejectedSettle = {
      ...usdList.items[2]!,
      id: CA_SETTLE_READY_ID,
      unbridgedReceiptCount: 2,
    };
    const usdClient = makeFieldClient({
      orgBaseCurrency: 'USD',
      cashAdvancesList: vi.fn(async ({ projectId }) => ({
        ...makeCashAdvancesList(projectId),
        projectCurrency: 'USD' as const,
        items: [usdUnbridged, vndUnbridged, priorRejectedSettle],
      })) as unknown as NonNullable<ManagerApprovalsClient['projects']['cashAdvances']>['list'],
      cashAdvancesLive: vi.fn(async ({ projectId }) => ({
        projectId,
        financeEnabled: true,
        items: [
          {
            advanceId: usdUnbridged.id,
            financeAdvanceId: null,
            financeAdvanceStatus: null,
            financeAdvanceAmount: null,
            financeAdvanceSettledAmount: null,
            financeAdvanceRemainingAmount: null,
            financeAdvanceCurrency: null,
            financeAdvanceProposalId: null,
            financeAdvanceProposalStatus: null,
            financeAdvanceDecisionNote: null,
            financePayoutVoucherId: null,
            financePayoutJournalEntryId: null,
            settlementClaims: [],
          },
          {
            advanceId: vndUnbridged.id,
            financeAdvanceId: null,
            financeAdvanceStatus: null,
            financeAdvanceAmount: null,
            financeAdvanceSettledAmount: null,
            financeAdvanceRemainingAmount: null,
            financeAdvanceCurrency: null,
            financeAdvanceProposalId: null,
            financeAdvanceProposalStatus: null,
            financeAdvanceDecisionNote: null,
            financePayoutVoucherId: null,
            financePayoutJournalEntryId: null,
            settlementClaims: [],
          },
          {
            advanceId: priorRejectedSettle.id,
            financeAdvanceId: FIN_ADV_ID,
            financeAdvanceStatus: 'disbursed' as const,
            financeAdvanceAmount: '6000000',
            financeAdvanceSettledAmount: '0',
            financeAdvanceRemainingAmount: '6000000',
            financeAdvanceCurrency: 'USD' as const,
            financeAdvanceProposalId: null,
            financeAdvanceProposalStatus: 'executed' as const,
            financeAdvanceDecisionNote: null,
            financePayoutVoucherId: null,
            financePayoutJournalEntryId: null,
            settlementClaims: [
              {
                settlementId: SETTLEMENT_ID,
                financeClaimId: CLAIM_ID,
                financeClaimStatus: 'draft' as const,
                financeClaimProposalId: PROP_REJECTED_ID,
                financeClaimProposalStatus: 'rejected' as const,
                financeClaimDecisionNote: 'Cần bổ sung hóa đơn đỏ',
                settlementJournalEntryId: null,
                deltaVoucherId: null,
              },
            ],
          },
        ],
      })) as unknown as NonNullable<
        ManagerApprovalsClient['projects']['cashAdvances']
      >['liveFinanceStatus'],
    });

    const outcome = await loadManagerApprovalsFromServer({
      client: usdClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-us',
      userId: USER_1_ID,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.orgBaseCurrency).toBe('USD');

    const usdAdv = outcome.value.cashAdvances.find((a) => a.id === usdUnbridged.id);
    const vndAdv = outcome.value.cashAdvances.find((a) => a.id === vndUnbridged.id);
    const blockedSettle = outcome.value.cashAdvances.find((a) => a.id === priorRejectedSettle.id);

    expect(resolveCashAdvanceBookCurrency(usdAdv!, outcome.value.orgBaseCurrency)).toBe('USD');
    expect(usdAdv?.currency).toBe('USD');
    expect(resolveCashAdvanceBookCurrency(vndAdv!, outcome.value.orgBaseCurrency)).toBe('USD');
    expect(vndAdv?.currency).toBe('VND');
    expect(resolveCashAdvanceBookCurrency(usdAdv!, null)).toBeNull();
    expect(blockedSettle?.financeStage).toBe('settlement_rejected');
    expect(blockedSettle?.financeAdvanceDecisionNote).toBe('Cần bổ sung hóa đơn đỏ');
  });
});

describe('Pure BigInt decimal-string money summaries and delta formatting (zero JS float math)', () => {
  it('formats signed decimal money, hours, and schedule deltas without precision loss', () => {
    expect(formatSignedDecimalMoney('9007199254740993', 'VND', 'vi')).toBe('+9.007.199.254.740.993 ₫');
    expect(formatSignedDecimalMoney('-3500000', 'VND', 'vi')).toBe('-3.500.000 ₫');
    expect(formatSignedDecimalMoney('0', 'VND', 'vi')).toBe('0 ₫');
    expect(formatSignedDecimalMoney('1250.5', 'USD', 'en')).toBe('+1,250.50 USD');
    expect(formatSignedHoursDelta(150)).toBe('+2h 30m');
    expect(formatSignedHoursDelta(-60)).toBe('-1h');
    expect(formatSignedHoursDelta(0)).toBe('0m');
    expect(formatSignedDaysDelta(5)).toBe('+5');
    expect(formatSignedDaysDelta(-2)).toBe('-2');
    expect(formatSignedDaysDelta(0)).toBe('0');
    expect(decimalMoneyAmountsDiffer('5000000', '5200000')).toBe(true);
    expect(decimalMoneyAmountsDiffer('5000000.00', '5000000')).toBe(false);
    expect(computeWorkOrderGrossPreview('5000000', '10%', 'VND')).toEqual({
      net: '5000000',
      vat: '500000',
      gross: '5500000',
    });
    expect(computeWorkOrderGrossPreview('1234567', '8%', 'VND')).toEqual({
      net: '1234567',
      vat: '98765',
      gross: '1333332',
    });
    expect(computeWorkOrderGrossPreview('123.4567', '8%', 'USD')).toEqual({
      net: '123.4567',
      vat: '9.88',
      gross: '133.3367',
    });
    expect(computeWorkOrderGrossPreview('5000000', 'KCT', 'VND')).toEqual({
      net: '5000000',
      vat: '0',
      gross: '5000000',
    });
    expect(
      cashAdvanceHasOverspend({
        amount: '5000000.0000',
        settledExpenseAmount: '5500000.0000',
        overspendReimbursedAmount: '0.0000',
      }),
    ).toBe(true);
    expect(
      cashAdvanceHasOverspend({
        amount: '5000000.0000',
        settledExpenseAmount: '4000000.0000',
        overspendReimbursedAmount: '0.0000',
      }),
    ).toBe(false);
    expect(validateCashAdvanceExchangeRateInput('25400.123456')).toEqual({
      ok: true,
      value: '25400.123456',
    });
    expect(validateCashAdvanceExchangeRateInput('25.450', 'VND')).toEqual({
      ok: true,
      value: '25450',
    });
    expect(validateCashAdvanceExchangeRateInput('25,450', 'VND')).toEqual({
      ok: true,
      value: '25450',
    });
    expect(validateCashAdvanceExchangeRateInput('25450,5', 'VND')).toEqual({
      ok: true,
      value: '25450.5',
    });
    expect(validateCashAdvanceExchangeRateInput('25.450,5', 'VND')).toEqual({
      ok: true,
      value: '25450.5',
    });
    // Non-VND book currency (e.g., EUR -> USD): lone separator is a decimal point, never 1000x
    expect(validateCashAdvanceExchangeRateInput('1.085', 'USD')).toEqual({
      ok: true,
      value: '1.085',
    });
    expect(validateCashAdvanceExchangeRateInput('1,085', 'USD')).toEqual({
      ok: true,
      value: '1.085',
    });
    expect(validateExchangeRateInput('25.450')).toEqual({
      ok: true,
      value: '25450',
    });
    expect(validateExchangeRateInput('25450,5')).toEqual({
      ok: true,
      value: '25450.5',
    });
    expect(validateCashAdvanceExchangeRateInput('025400')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCashAdvanceExchangeRateInput('25400.1234567')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(computeConvertedBookAmount('100', '25450.5', 'VND')).toBe('2545050');
    expect(computeConvertedBookAmount('5000000', '0.000039', 'USD')).toBe('195');
    expect(computeConvertedBookAmount('100', '152.345', 'JPY')).toBe('15235');
    expect(computeConvertedBookAmount('100', '0.30754', 'KWD')).toBe('30.754');
  });

  it('summarizes change orders, work orders, and cash advances by currency using BigInt math', () => {
    const cos: CachedManagerApprovalChangeOrder[] = [
      {
        id: CO_APPROVED_ID,
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        code: 'CO-001',
        seqNo: 1,
        title: 'T1',
        description: null,
        amountDelta: '9007199254740993',
        currency: 'VND',
        hoursDeltaMinutes: 0,
        scheduleDeltaDays: 0,
        status: 'approved',
        approvedVia: 'portal',
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: null,
        decidedAt: null,
        tainted: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: CO_SENT_ID,
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        code: 'CO-002',
        seqNo: 2,
        title: 'T2',
        description: null,
        amountDelta: '7',
        currency: 'VND',
        hoursDeltaMinutes: 0,
        scheduleDeltaDays: 0,
        status: 'sent',
        approvedVia: null,
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: null,
        decidedAt: null,
        tainted: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: CO_DRAFT_ID,
        projectId: PROJECT_2_ID,
        projectName: 'P2',
        code: 'CO-003',
        seqNo: 3,
        title: 'T3',
        description: null,
        amountDelta: '0.3',
        currency: 'USD',
        hoursDeltaMinutes: 0,
        scheduleDeltaDays: 0,
        status: 'draft',
        approvedVia: null,
        esignEnvelopeId: null,
        decisionNote: null,
        decidedByName: null,
        decidedAt: null,
        tainted: false,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    expect(summarizeChangeOrdersByCurrency(cos)).toEqual([
      { currency: 'VND', total: '9007199254741000' },
      { currency: 'USD', total: '0.3' },
    ]);

    const wos: CachedManagerApprovalWorkOrder[] = [
      {
        id: WO_SUBMITTED_ID,
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        vendorName: 'Vendor A',
        vendorKind: 'person',
        vendorPartyId: null,
        title: 'WO 1',
        agreedAmount: '5000000',
        latestClaimedAmount: '5200000.25',
        currency: 'VND',
        vatRate: 'KCT',
        dueOn: null,
        status: 'submitted',
        latestRoundNo: 1,
        pitReminderRequired: true,
        financeEnabled: true,
        createdAt: '2026-12-20T00:00:00.000Z',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    expect(summarizeWorkOrdersByCurrency(wos)).toEqual([{ currency: 'VND', total: '5200000.25' }]);

    const cas: CachedManagerApprovalCashAdvance[] = [
      {
        id: CA_UNBRIDGED_ID,
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        recipientPartyId: PARTY_1_ID,
        recipientName: 'Lan',
        purpose: 'Mua vật tư',
        advanceDate: '2026-12-20',
        dueDate: null,
        amount: '100.1000',
        settledExpenseAmount: '0.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '100.1000',
        currency: 'USD',
        status: 'open',
        isOverdue: false,
        financeStage: 'unbridged',
        financeEnabled: true,
        financeAdvanceId: null,
        financeAdvanceStatus: null,
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: null,
        financeAdvanceProposalStatus: null,
        financeAdvanceDecisionNote: null,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        pendingSettlementProposalId: null,
        pendingInboxProposal: null,
        note: null,
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: CA_ADV_PENDING_ID,
        projectId: PROJECT_1_ID,
        projectName: 'P1',
        recipientPartyId: PARTY_1_ID,
        recipientName: 'Hung',
        purpose: 'Công tác',
        advanceDate: '2026-12-20',
        dueDate: null,
        amount: '200.2000',
        settledExpenseAmount: '0.0000',
        returnedCashAmount: '0.0000',
        overspendReimbursedAmount: '0.0000',
        openRemainingAmount: '200.2000',
        currency: 'USD',
        status: 'open',
        isOverdue: false,
        financeStage: 'advance_pending',
        financeEnabled: true,
        financeAdvanceId: FIN_ADV_ID,
        financeAdvanceStatus: 'pending_approval',
        financeAdvanceCurrency: 'VND',
        financeAdvanceProposalId: PROP_ADV_ID,
        financeAdvanceProposalStatus: 'pending',
        financeAdvanceDecisionNote: null,
        unbridgedReceiptCount: 0,
        unbridgedCashReturnCount: 0,
        pendingSettlementProposalId: null,
        pendingInboxProposal: null,
        note: null,
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ];
    expect(summarizeCashAdvancesByCurrency(cas)).toEqual([{ currency: 'USD', total: '300.3' }]);
  });
});

describe('StepUpGate + MFA recovery, idempotency, validation, and offline write blocking', () => {
  it('recovers R2 changeOrders.apply via StepUpGate + session.stepUpMfa() and reuses the same idempotencyKey', async () => {
    const seenKeys: string[] = [];
    let attempt = 0;
    const applyMock = vi.fn(async (input: { idempotencyKey: string }) => {
      seenKeys.push(input.idempotencyKey);
      attempt += 1;
      if (attempt === 1) {
        throw Object.assign(new Error('step up required'), { status: 403, code: 'STEP_UP_REQUIRED' });
      }
      return {
        changeOrder: { ...makeChangeOrdersList(PROJECT_1_ID).items[2]!, status: 'applied' as const },
        projectBudgetAmount: '125000000.00',
        projectBudgetHours: '130.00',
        projectTargetOn: '2027-01-10',
        appliedMilestoneId: null,
        appliedBudgetLineId: null,
      };
    });

    const serverStepUp = vi.fn(async () => ({ ok: true as const }));
    const authenticate = vi.fn(async () => true);
    let clock = 10_000;
    const stepUp = createStepUpGate({
      localAuth: { level: async () => 'biometric', authenticate },
      now: () => clock,
      serverStepUp,
    });

    const client = makeFieldClient({
      changeOrdersApply: applyMock as unknown as NonNullable<
        ManagerApprovalsClient['projects']['changeOrders']
      >['apply'],
    });

    const res = await applyChangeOrderOnServer({
      client,
      stepUp,
      crypto: counterCrypto(),
      projectId: PROJECT_1_ID,
      changeOrderId: CO_APPROVED_ID,
      prompt: 'Apply CO-001',
    });

    expect(res.ok).toBe(true);
    expect(serverStepUp).toHaveBeenCalledTimes(1);
    expect(applyMock).toHaveBeenCalledTimes(2);
    expect(seenKeys[0]).toBeDefined();
    expect(seenKeys[0]).toBe(seenKeys[1]);
    clock += 1000;
    expect(isManagerApprovalStepUpError({ status: 403, code: 'STEP_UP_REQUIRED' })).toBe(true);
    expect(isManagerApprovalStepUpError({ status: 403, code: 'MFA_REQUIRED' })).toBe(true);
    expect(isManagerApprovalStepUpError({ status: 409, code: 'CHANGE_ORDER_ESIGN_LOCKED' })).toBe(
      false,
    );
  });

  it('classifies biometric cancel and server MFA refusal outcomes cleanly on R2 apply', async () => {
    const client = makeFieldClient();
    const cancelledStepUp: StepUpGate = {
      confirm: vi.fn(async () => false),
      run: vi.fn(async () => ({ ok: false as const, reason: 'biometric' as const })),
      reset: vi.fn(),
    };
    const cancelled = await applyChangeOrderOnServer({
      client,
      stepUp: cancelledStepUp,
      crypto: counterCrypto(),
      projectId: PROJECT_1_ID,
      changeOrderId: CO_APPROVED_ID,
      prompt: 'Apply CO-001',
    });
    expect(cancelled).toMatchObject({ ok: false, reason: 'biometric' });
    expect(client.projects.changeOrders?.apply).not.toHaveBeenCalled();

    const mismatchStepUp: StepUpGate = {
      confirm: vi.fn(async () => true),
      run: vi.fn(async () => ({
        ok: false as const,
        reason: 'server-mfa-account-mismatch' as const,
      })),
      reset: vi.fn(),
    };
    const mismatch = await applyChangeOrderOnServer({
      client,
      stepUp: mismatchStepUp,
      crypto: counterCrypto(),
      projectId: PROJECT_1_ID,
      changeOrderId: CO_APPROVED_ID,
      prompt: 'Apply CO-001',
    });
    expect(mismatch).toMatchObject({ ok: false, reason: 'server-mfa-account-mismatch' });
  });

  it('blocks every write action immediately when offline without invoking RPCs or biometric prompts', async () => {
    const client = makeFieldClient();
    const stepUpRun = vi.fn();
    const stepUp: StepUpGate = {
      confirm: vi.fn(async () => true),
      run: stepUpRun,
      reset: vi.fn(),
    };
    const crypto = counterCrypto();

    const r1 = await recordChangeOrderDecisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      changeOrderId: CO_SENT_ID,
      decision: 'approved',
      isOffline: true,
    });
    const r2 = await applyChangeOrderOnServer({
      client,
      stepUp,
      crypto,
      projectId: PROJECT_1_ID,
      changeOrderId: CO_APPROVED_ID,
      prompt: 'Apply',
      isOffline: true,
    });
    const r3 = await acceptWorkOrderOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_SUBMITTED_ID,
      isOffline: true,
    });
    const r4 = await requestWorkOrderRevisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_SUBMITTED_ID,
      decisionNote: 'Thiếu biên bản nghiệm thu',
      isOffline: true,
    });
    const r5 = await proposeCashAdvanceFinanceOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_UNBRIDGED_ID,
      isOffline: true,
    });
    const r6 = await proposeCashAdvanceSettlementOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_SETTLE_READY_ID,
      isOffline: true,
    });
    const fullClient = {
      ...client,
      inbox: {
        ...client.inbox,
        approve: vi.fn(),
        reject: vi.fn(),
      },
    } as unknown as LudyClient;
    const r7 = await approveCashAdvanceFinanceVoucherOnServer({
      client: fullClient,
      stepUp,
      crypto,
      proposalId: PROP_ADV_ID,
      revision: 3,
      prompt: 'Approve voucher',
      isOffline: true,
    });
    const r8 = await rejectCashAdvanceFinanceVoucherOnServer({
      client: fullClient,
      proposalId: PROP_ADV_ID,
      reason: 'Sai chứng từ',
      isOffline: true,
    });

    expect(r1).toMatchObject({ ok: false, kind: 'offline' });
    expect(r2).toMatchObject({ ok: false, reason: 'error', kind: 'offline' });
    expect(r3).toMatchObject({ ok: false, kind: 'offline' });
    expect(r4).toMatchObject({ ok: false, kind: 'offline' });
    expect(r5).toMatchObject({ ok: false, kind: 'offline' });
    expect(r6).toMatchObject({ ok: false, kind: 'offline' });
    expect(r7).toMatchObject({ ok: false, reason: 'offline' });
    expect(r8).toMatchObject({ ok: false, reason: 'offline' });
    expect(stepUpRun).not.toHaveBeenCalled();
    expect(client.projects.changeOrders?.recordInternalDecision).not.toHaveBeenCalled();
    expect(client.projects.workOrders?.accept).not.toHaveBeenCalled();
    expect(client.projects.cashAdvances?.proposeFinanceAdvance).not.toHaveBeenCalled();

    // Cached snapshot + pending live query or generic refresh failure must stay strictly read-only
    expect(isManagerApprovalsReadOnly({ isReadOnly: false, liveOutcome: undefined })).toBe(true);
    expect(
      isManagerApprovalsReadOnly({
        isReadOnly: false,
        liveOutcome: { ok: false, kind: 'generic', code: null, message: null },
      }),
    ).toBe(true);
    expect(
      isManagerApprovalsReadOnly({
        isReadOnly: false,
        liveOutcome: { ok: false, kind: 'offline', code: null, message: null },
      }),
    ).toBe(true);
    const liveLoaded = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(liveLoaded.ok).toBe(true);
    expect(isManagerApprovalsReadOnly({ isReadOnly: false, liveOutcome: liveLoaded })).toBe(false);
    expect(isManagerApprovalsReadOnly({ isReadOnly: true, liveOutcome: liveLoaded })).toBe(true);
  });

  it('validates notes, sends idempotency keys, maps conflict codes, and enforces single-flight lock', async () => {
    expect(validateWorkOrderRevisionNote('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(
      validateWorkOrderRevisionNote('a'.repeat(MAX_WORK_ORDER_DECISION_NOTE_LEN + 1)),
    ).toEqual({
      ok: false,
      reason: 'too_long',
      max: MAX_WORK_ORDER_DECISION_NOTE_LEN,
    });
    expect(validateWorkOrderRevisionNote('bad\u0007note')).toEqual({
      ok: false,
      reason: 'control_chars',
    });
    expect(
      validateChangeOrderDecisionNote('x'.repeat(MAX_CHANGE_ORDER_DECISION_NOTE_LEN + 1)),
    ).toEqual({
      ok: false,
      reason: 'too_long',
      max: MAX_CHANGE_ORDER_DECISION_NOTE_LEN,
    });

    expect(normalizeManagerApprovalsError({ code: 'CHANGE_ORDER_ESIGN_LOCKED' })).toMatchObject({
      ok: false,
      kind: 'conflict',
    });
    expect(normalizeManagerApprovalsError({ code: 'PROJECT_WORK_ORDER_NOT_SUBMITTED' })).toMatchObject({
      ok: false,
      kind: 'conflict',
    });
    expect(normalizeManagerApprovalsError({ code: 'PROJECT_CASH_ADVANCE_PROPOSAL_ACTIVE' })).toMatchObject({
      ok: false,
      kind: 'conflict',
    });

    const client = makeFieldClient();
    const crypto = counterCrypto();
    const decided = await recordChangeOrderDecisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      changeOrderId: CO_SENT_ID,
      decision: 'approved',
      decisionNote: '  Khách đã xác nhận qua email  ',
    });
    expect(decided.ok).toBe(true);
    expect(client.projects.changeOrders?.recordInternalDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        changeOrderId: CO_SENT_ID,
        decision: 'approved',
        approvedVia: 'internal',
        decisionNote: 'Khách đã xác nhận qua email',
        idempotencyKey: expect.any(String),
      }),
    );

    const accepted = await acceptWorkOrderOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_SUBMITTED_ID,
      acceptedAmount: '5200000',
      createVendorPartyIfMissing: true,
    });
    expect(accepted.ok).toBe(true);
    expect(client.projects.workOrders?.accept).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        workOrderId: WO_SUBMITTED_ID,
        acceptedAmount: '5200000',
        createFinancePayableProposal: true,
        createVendorPartyIfMissing: true,
        idempotencyKey: expect.any(String),
      }),
    );

    const revRejected = await requestWorkOrderRevisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_SUBMITTED_ID,
      decisionNote: '   ',
    });
    expect(revRejected).toMatchObject({ ok: false, code: 'WORK_ORDER_REVISION_NOTE_REQUIRED' });
    expect(client.projects.workOrders?.requestRevision).not.toHaveBeenCalled();

    const revSent = await requestWorkOrderRevisionOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      workOrderId: WO_SUBMITTED_ID,
      decisionNote: 'Cần bổ sung ảnh nghiệm thu',
    });
    expect(revSent.ok).toBe(true);

    const proposedAdv = await proposeCashAdvanceFinanceOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_UNBRIDGED_ID,
      exchangeRate: '25400',
    });
    expect(proposedAdv.ok).toBe(true);
    expect(client.projects.cashAdvances?.proposeFinanceAdvance).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_1_ID,
        advanceId: CA_UNBRIDGED_ID,
        exchangeRate: '25400',
        idempotencyKey: expect.any(String),
      }),
    );

    const proposedSettle = await proposeCashAdvanceSettlementOnServer({
      client,
      crypto,
      projectId: PROJECT_1_ID,
      advanceId: CA_SETTLE_READY_ID,
    });
    expect(proposedSettle.ok).toBe(true);

    const lock = createManagerApprovalActionLock();
    expect(lock.tryAcquire(`co:${CO_APPROVED_ID}`)).toBe(true);
    expect(lock.tryAcquire(`co:${CO_APPROVED_ID}`)).toBe(false);
    lock.release(`co:${CO_APPROVED_ID}`);
    expect(lock.tryAcquire(`co:${CO_APPROVED_ID}`)).toBe(true);
  });
});

describe('Encrypted cache version safety, chunking, snapshot mutations, and i18n parity', () => {
  it('defaults legacy v1 snapshots without new arrays to empty arrays and round-trips new arrays within UTF-8 chunk limits', async () => {
    const legacy = sanitizeManagerApprovalsSnapshot({
      v: 1,
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      isManagerScoped: true,
      savedAt: 1_760_000_000_000,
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
    });
    expect(legacy).not.toBeNull();
    expect(legacy?.changeOrders).toEqual([]);
    expect(legacy?.workOrders).toEqual([]);
    expect(legacy?.cashAdvances).toEqual([]);

    const store = memoryStore();
    const cache = createTeamworkManagerApprovalsCache(store);
    const client = makeFieldClient();
    const loadedServer = await loadManagerApprovalsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      now: 1_760_000_000_000,
    });
    expect(loadedServer.ok).toBe(true);
    if (!loadedServer.ok) return;

    const { v: _v, ...withoutVersion } = loadedServer.value;
    expect(await cache.save(withoutVersion)).toBe(true);

    for (const [key, val] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.managerApprovals.v1.')) {
        expect(encoder.encode(val).length).toBeLessThanOrEqual(
          MAX_MANAGER_APPROVALS_CACHE_CHUNK_BYTES,
        );
      }
    }

    const hydrated = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(hydrated?.changeOrders).toHaveLength(3);
    expect(hydrated?.workOrders).toHaveLength(1);
    expect(hydrated?.cashAdvances).toHaveLength(5);
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();

    // Immutable snapshot mutations
    const patchedCo = patchChangeOrderInSnapshot(hydrated, CO_SENT_ID, { status: 'approved' });
    expect(patchedCo?.changeOrders.find((c) => c.id === CO_SENT_ID)?.status).toBe('approved');
    const removedCo = removeChangeOrderFromSnapshot(patchedCo, CO_APPROVED_ID);
    expect(removedCo?.changeOrders).toHaveLength(2);
    const removedWo = removeWorkOrderFromSnapshot(removedCo, WO_SUBMITTED_ID);
    expect(removedWo?.workOrders).toHaveLength(0);
    const patchedCa = patchCashAdvanceInSnapshot(removedWo, CA_UNBRIDGED_ID, {
      financeStage: 'advance_pending',
    });
    expect(patchedCa?.cashAdvances.find((c) => c.id === CA_UNBRIDGED_ID)?.financeStage).toBe(
      'advance_pending',
    );
    const removedCa = removeCashAdvanceFromSnapshot(patchedCa, CA_ADV_PENDING_ID);
    expect(removedCa?.cashAdvances).toHaveLength(4);

    // Sign-out / org-switch clear wipes storage completely
    await cache.clear();
    expect(store.data.size).toBe(0);

    // Capping > 60 items sets changeOrdersTruncated so offline UI shows truncation banner
    const overflowCos = Array.from({ length: MAX_CACHED_APPROVAL_CHANGE_ORDERS + 2 }, (_, idx) => ({
      ...loadedServer.value.changeOrders[0]!,
      id: `01950000-0000-7000-8000-0000000f${idx.toString(16).padStart(4, '0')}`,
      code: `CO-${idx + 1}`,
    }));
    const capped = sanitizeManagerApprovalsSnapshot({
      ...loadedServer.value,
      changeOrders: overflowCos,
    });
    expect(capped?.changeOrders).toHaveLength(MAX_CACHED_APPROVAL_CHANGE_ORDERS);
    expect(capped?.changeOrdersTruncated).toBe(true);
  });

  it('maintains VI/EN parity for all new field approval keys with zero em dashes or assistant wording', () => {
    const fieldKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter(
      (k) =>
        k.startsWith('teamwork.managerApprovals.changeOrder.') ||
        k.startsWith('teamwork.managerApprovals.workOrder.') ||
        k.startsWith('teamwork.managerApprovals.cashAdvance.') ||
        k === 'teamwork.managerApprovals.filter.changeOrders' ||
        k === 'teamwork.managerApprovals.filter.workOrders' ||
        k === 'teamwork.managerApprovals.filter.cashAdvances' ||
        k === 'teamwork.managerApprovals.section.changeOrders' ||
        k === 'teamwork.managerApprovals.section.workOrders' ||
        k === 'teamwork.managerApprovals.section.cashAdvances',
    );
    expect(fieldKeys.length).toBeGreaterThanOrEqual(60);

    const placeholderRe = /\{[a-zA-Z0-9_]+\}/g;
    for (const key of fieldKeys) {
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

    const viewSource = readFileSync(
      join(__dirname, '..', 'src', 'screens', 'teamwork', 'ManagerApprovalsView.tsx'),
      'utf8',
    );
    expect(viewSource).toContain("setFilter('change_orders')");
    expect(viewSource).toContain("setFilter('work_orders')");
    expect(viewSource).toContain("setFilter('cash_advances')");
    expect(viewSource).not.toMatch(/[\u2014\u2013]/);
  });
});
