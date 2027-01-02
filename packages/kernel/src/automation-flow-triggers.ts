// SPDX-License-Identifier: AGPL-3.0-only
// Outbox payload normalizers and trigger metadata registry for Ludy Flows
// (#13408, Refs #13365, docs/plan/ludy-flows.md §3).
import type { FlowTriggerEvent } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { FlowFieldAllowlist } from './automation-flow-dsl.ts';

export interface TriggerSpec {
  readonly module: string;
  readonly confidential: boolean;
  readonly fields: FlowFieldAllowlist;
}

export const FLOW_TRIGGER_SPECS: Readonly<Record<FlowTriggerEvent, TriggerSpec>> = {
  'crm.deal.won': {
    module: 'crm',
    confidential: false,
    fields: {
      'deal.id': { kind: 'string' },
      'deal.amount': { kind: 'decimal' },
      'deal.currency': { kind: 'string' },
      'deal.stageId': { kind: 'string' },
      'deal.ownerUserId': { kind: 'string' },
      'party.id': { kind: 'string' },
      'party.kind': { kind: 'string' },
      'party.hasTaxCode': { kind: 'boolean' },
    },
  },
  'crm.deal.stage_changed': {
    module: 'crm',
    confidential: false,
    fields: {
      'deal.id': { kind: 'string' },
      'deal.amount': { kind: 'decimal' },
      'deal.currency': { kind: 'string' },
      'deal.stageKind': { kind: 'string' },
      'deal.stageId': { kind: 'string' },
      'deal.fromStageId': { kind: 'string' },
      'party.id': { kind: 'string' },
    },
  },
  'crm.quote.accepted': {
    module: 'crm',
    confidential: false,
    fields: {
      'quote.id': { kind: 'string' },
      'quote.total': { kind: 'decimal' },
      'quote.currency': { kind: 'string' },
      'deal.id': { kind: 'string' },
      'salesOrder.id': { kind: 'string' },
      'party.id': { kind: 'string' },
      'party.kind': { kind: 'string' },
    },
  },
  'crm.booking.scheduled': {
    module: 'crm',
    confidential: false,
    fields: {
      'booking.id': { kind: 'string' },
      'booking.eventTypeId': { kind: 'string' },
      'booking.hostUserId': { kind: 'string' },
      'booking.hasDeal': { kind: 'boolean' },
      'party.id': { kind: 'string' },
      'party.kind': { kind: 'string' },
    },
  },
  'crm.booking.cancelled': {
    module: 'crm',
    confidential: false,
    fields: {
      'booking.id': { kind: 'string' },
      'booking.eventTypeId': { kind: 'string' },
      'booking.hostUserId': { kind: 'string' },
      'party.id': { kind: 'string' },
      'party.kind': { kind: 'string' },
    },
  },
  'crm.deal.stale': {
    module: 'crm',
    confidential: false,
    fields: {
      'deal.id': { kind: 'string' },
      'deal.staleDays': { kind: 'number' },
      'deal.amount': { kind: 'decimal' },
      'deal.stageId': { kind: 'string' },
      'deal.ownerUserId': { kind: 'string' },
      'party.id': { kind: 'string' },
      'conversation.id': { kind: 'string' },
    },
  },
  'sign.envelope.completed': {
    module: 'sign',
    confidential: true,
    fields: {
      'envelope.id': { kind: 'string' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
      'envelope.hasDeal': { kind: 'boolean' },
      'envelope.hasDeposit': { kind: 'boolean' },
      'deal.id': { kind: 'string' },
    },
  },
  'sign.envelope.expiring_soon': {
    module: 'sign',
    confidential: true,
    fields: {
      'envelope.id': { kind: 'string' },
      'envelope.daysUntilExpiry': { kind: 'number' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
    },
  },
  'sign.envelope.attention_needed': {
    module: 'sign',
    confidential: true,
    fields: {
      'envelope.id': { kind: 'string' },
      'envelope.reason': { kind: 'string' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
      'envelope.openChangeRequestCount': { kind: 'number' },
      'envelope.daysSinceEvent': { kind: 'number' },
      'envelope.bucket': { kind: 'string' },
    },
  },
  'sign.seal_cert.expiring_soon': {
    module: 'sign',
    confidential: true,
    fields: {
      'sealCert.asOfDate': { kind: 'string' },
      'sealCert.period': { kind: 'string' },
      'sealCert.mode': { kind: 'string' },
      'sealCert.expiryStatus': { kind: 'string' },
      'sealCert.daysUntilExpiry': { kind: 'number' },
      'sealCert.bucket': { kind: 'string' },
      'sealCert.bucketLabel': { kind: 'string' },
      'sealCert.expiredCount': { kind: 'number' },
      'sealCert.expiringSoonCount': { kind: 'number' },
      'sealCert.sevenDayCount': { kind: 'number' },
      'sealCert.fourteenDayCount': { kind: 'number' },
      'sealCert.thirtyDayCount': { kind: 'number' },
      'sealCert.needsReview': { kind: 'boolean' },
      'sealCert.hasData': { kind: 'boolean' },
    },
  },
  'sign.scheduled_send.missed': {
    module: 'sign',
    confidential: true,
    fields: {
      'scheduledSend.asOfDate': { kind: 'string' },
      'scheduledSend.period': { kind: 'string' },
      'scheduledSend.bucket': { kind: 'string' },
      'scheduledSend.bucketLabel': { kind: 'string' },
      'scheduledSend.totalAffectedCount': { kind: 'number' },
      'scheduledSend.missedCount': { kind: 'number' },
      'scheduledSend.stuckOverdueCount': { kind: 'number' },
      'scheduledSend.missedFailedCount': { kind: 'number' },
      'scheduledSend.failedOtherCount': { kind: 'number' },
      'scheduledSend.oldestAgeHours': { kind: 'number' },
      'scheduledSend.lt24hCount': { kind: 'number' },
      'scheduledSend.h24_72Count': { kind: 'number' },
      'scheduledSend.d3_7Count': { kind: 'number' },
      'scheduledSend.d7PlusCount': { kind: 'number' },
      'scheduledSend.truncated': { kind: 'boolean' },
      'scheduledSend.needsReview': { kind: 'boolean' },
      'scheduledSend.hasData': { kind: 'boolean' },
    },
  },
  'sign.obligation.renewal_due': {
    module: 'sign',
    confidential: true,
    fields: {
      'obligation.id': { kind: 'string' },
      'obligation.expiryDate': { kind: 'string' },
      'obligation.daysUntilRenewal': { kind: 'number' },
      'obligation.bucket': { kind: 'string' },
      'obligation.autoRenew': { kind: 'boolean' },
      'obligation.renewalNoticeDays': { kind: 'number' },
      'envelope.id': { kind: 'string' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
      'envelope.isMultiDocument': { kind: 'boolean' },
    },
  },
  'sign.installment.due': {
    module: 'sign',
    confidential: true,
    fields: {
      'installment.id': { kind: 'string' },
      'installment.seq': { kind: 'number' },
      'installment.amount': { kind: 'decimal' },
      'installment.currency': { kind: 'string' },
      'installment.dueDate': { kind: 'string' },
      'installment.daysUntilDue': { kind: 'number' },
      'installment.overdueDays': { kind: 'number' },
      'installment.bucket': { kind: 'string' },
      'envelope.id': { kind: 'string' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
    },
  },
  'finance.payment_collection.received': {
    module: 'finance',
    confidential: false,
    fields: {
      'collection.intentId': { kind: 'string' },
      'collection.amount': { kind: 'decimal' },
      'collection.currency': { kind: 'string' },
      'collection.provider': { kind: 'string' },
      'collection.legalEntityId': { kind: 'string' },
      'collection.hasExistingProposal': { kind: 'boolean' },
    },
  },
  'finance.voucher.recorded': {
    module: 'finance',
    confidential: false,
    fields: {
      'voucher.id': { kind: 'string' },
      'voucher.type': { kind: 'string' },
      'voucher.amount': { kind: 'decimal' },
      'voucher.legalEntityId': { kind: 'string' },
    },
  },
  'finance.bank.imported': {
    module: 'finance',
    confidential: false,
    fields: {
      'bankImport.importId': { kind: 'string' },
      'bankImport.legalEntityId': { kind: 'string' },
      'bankImport.totalLines': { kind: 'number' },
      'bankImport.ambiguousCount': { kind: 'number' },
      'bankImport.conflictCount': { kind: 'number' },
      'bankImport.hasConflicts': { kind: 'boolean' },
      'bankImport.needsReview': { kind: 'boolean' },
    },
  },
  'finance.portal_list.recorded': {
    module: 'finance',
    confidential: false,
    fields: {
      'portalList.listId': { kind: 'string' },
      'portalList.legalEntityId': { kind: 'string' },
      'portalList.period': { kind: 'string' },
      'portalList.direction': { kind: 'string' },
      'portalList.status': { kind: 'string' },
      'portalList.rowCount': { kind: 'number' },
      'portalList.skippedCount': { kind: 'number' },
      'portalList.ownSalesCount': { kind: 'number' },
      'portalList.otherBuyerCount': { kind: 'number' },
      'portalList.hasFailed': { kind: 'boolean' },
      'portalList.hasSkipped': { kind: 'boolean' },
      'portalList.hasOwnSales': { kind: 'boolean' },
      'portalList.hasOtherBuyer': { kind: 'boolean' },
      'portalList.needsReview': { kind: 'boolean' },
    },
  },
  'finance.invoice.overdue': {
    module: 'finance',
    confidential: false,
    fields: {
      'invoice.id': { kind: 'string' },
      'invoice.overdueDays': { kind: 'number' },
      'invoice.amountDue': { kind: 'decimal' },
      'invoice.currency': { kind: 'string' },
      'invoice.legalEntityId': { kind: 'string' },
      'party.id': { kind: 'string' },
      'party.hasZaloConsent': { kind: 'boolean' },
    },
  },
  'finance.payable.overdue': {
    module: 'finance',
    confidential: false,
    fields: {
      'payableOverdue.legalEntityId': { kind: 'string' },
      'payableOverdue.asOfDate': { kind: 'string' },
      'payableOverdue.bucket': { kind: 'string' },
      'payableOverdue.bucketLabel': { kind: 'string' },
      'payableOverdue.currency': { kind: 'string' },
      'payableOverdue.bucketAmountDue': { kind: 'decimal' },
      'payableOverdue.bucketSupplierCount': { kind: 'number' },
      'payableOverdue.bucketDocumentCount': { kind: 'number' },
      'payableOverdue.maxDaysOverdue': { kind: 'number' },
      'payableOverdue.oldestDueDate': { kind: 'string' },
      'payableOverdue.totalOverdueAmount': { kind: 'decimal' },
      'payableOverdue.totalOverdueSupplierCount': { kind: 'number' },
      'payableOverdue.totalOverdueDocumentCount': { kind: 'number' },
      'payableOverdue.estimatedDueDates': { kind: 'boolean' },
      'payableOverdue.truncated': { kind: 'boolean' },
      'payableOverdue.hasData': { kind: 'boolean' },
    },
  },
  'finance.advance.overdue': {
    module: 'finance',
    confidential: false,
    fields: {
      'advanceOverdue.legalEntityId': { kind: 'string' },
      'advanceOverdue.asOfDate': { kind: 'string' },
      'advanceOverdue.accountCode': { kind: 'string' },
      'advanceOverdue.bucket': { kind: 'string' },
      'advanceOverdue.bucketLabel': { kind: 'string' },
      'advanceOverdue.currency': { kind: 'string' },
      'advanceOverdue.bucketBalance': { kind: 'decimal' },
      'advanceOverdue.bucketPersonCount': { kind: 'number' },
      'advanceOverdue.maxDaysOpen': { kind: 'number' },
      'advanceOverdue.totalOverdueBalance': { kind: 'decimal' },
      'advanceOverdue.totalOverduePersonCount': { kind: 'number' },
      'advanceOverdue.unnamedBalance': { kind: 'decimal' },
      'advanceOverdue.overSettledCount': { kind: 'number' },
      'advanceOverdue.overSettledTotal': { kind: 'decimal' },
      'advanceOverdue.truncated': { kind: 'boolean' },
      'advanceOverdue.hasData': { kind: 'boolean' },
    },
  },
  'finance.bank.balance_mismatch': {
    module: 'finance',
    confidential: false,
    fields: {
      'bankMismatch.legalEntityId': { kind: 'string' },
      'bankMismatch.asOfDate': { kind: 'string' },
      'bankMismatch.accountCode': { kind: 'string' },
      'bankMismatch.statementDate': { kind: 'string' },
      'bankMismatch.driftBucket': { kind: 'string' },
      'bankMismatch.driftBucketLabel': { kind: 'string' },
      'bankMismatch.currency': { kind: 'string' },
      'bankMismatch.statementBalance': { kind: 'decimal' },
      'bankMismatch.ledgerBalance': { kind: 'decimal' },
      'bankMismatch.difference': { kind: 'decimal' },
      'bankMismatch.absDifference': { kind: 'decimal' },
      'bankMismatch.likelyCause': { kind: 'string' },
      'bankMismatch.likelyCauseLabel': { kind: 'string' },
      'bankMismatch.manualVoucherCount': { kind: 'number' },
      'bankMismatch.duplicateLineCount': { kind: 'number' },
      'bankMismatch.balanceBreakCount': { kind: 'number' },
      'bankMismatch.hasData': { kind: 'boolean' },
    },
  },
  'finance.expense_budget.threshold_crossed': {
    module: 'finance',
    confidential: false,
    fields: {
      'budget.legalEntityId': { kind: 'string' },
      'budget.month': { kind: 'string' },
      'budget.regime': { kind: 'string' },
      'budget.currency': { kind: 'string' },
      'budget.category': { kind: 'string' },
      'budget.status': { kind: 'string' },
      'budget.threshold': { kind: 'number' },
      'budget.warningPct': { kind: 'number' },
      'budget.percentUsed': { kind: 'number' },
      'budget.budgetAmount': { kind: 'decimal' },
      'budget.actualAmount': { kind: 'decimal' },
      'budget.remainingAmount': { kind: 'decimal' },
      'budget.totalBudget': { kind: 'decimal' },
      'budget.totalActual': { kind: 'decimal' },
    },
  },
  'finance.recurring_expense.due': {
    module: 'finance',
    confidential: false,
    fields: {
      'recurring.templateId': { kind: 'string' },
      'recurring.legalEntityId': { kind: 'string' },
      'recurring.month': { kind: 'string' },
      'recurring.category': { kind: 'string' },
      'recurring.voucherType': { kind: 'string' },
      'recurring.voucherDate': { kind: 'string' },
      'recurring.dayOfMonth': { kind: 'number' },
      'recurring.amount': { kind: 'decimal' },
      'recurring.currency': { kind: 'string' },
      'recurring.expenseAccount': { kind: 'string' },
      'recurring.cashAccount': { kind: 'string' },
      'recurring.hasParty': { kind: 'boolean' },
      'recurring.partyId': { kind: 'string' },
      'recurring.description': { kind: 'string' },
    },
  },
  'finance.month_end.approaching': {
    module: 'finance',
    confidential: false,
    fields: {
      'monthEnd.legalEntityId': { kind: 'string' },
      'monthEnd.period': { kind: 'string' },
      'monthEnd.window': { kind: 'string' },
      'monthEnd.daysUntilEnd': { kind: 'number' },
      'monthEnd.monthEndDate': { kind: 'string' },
      'monthEnd.hasData': { kind: 'boolean' },
      'monthEnd.status': { kind: 'string' },
      'monthEnd.statusLabel': { kind: 'string' },
      'monthEnd.windowLabel': { kind: 'string' },
      'monthEnd.pendingProposals': { kind: 'number' },
      'monthEnd.unbookedBankLines': { kind: 'number' },
      'monthEnd.portalListsCount': { kind: 'number' },
      'monthEnd.stockCloseOpen': { kind: 'boolean' },
      'monthEnd.stockCloseLabel': { kind: 'string' },
      'monthEnd.openItemsCount': { kind: 'number' },
      'monthEnd.isFirstWindowForPeriod': { kind: 'boolean' },
    },
  },
  'finance.tax_deadline.approaching': {
    module: 'finance',
    confidential: false,
    fields: {
      'taxDeadline.legalEntityId': { kind: 'string' },
      'taxDeadline.obligation': { kind: 'string' },
      'taxDeadline.obligationLabel': { kind: 'string' },
      'taxDeadline.period': { kind: 'string' },
      'taxDeadline.dueDate': { kind: 'string' },
      'taxDeadline.daysLeft': { kind: 'number' },
      'taxDeadline.bucket': { kind: 'string' },
      'taxDeadline.bucketLabel': { kind: 'string' },
      'taxDeadline.overdue': { kind: 'boolean' },
      'taxDeadline.readiness': { kind: 'string' },
      'taxDeadline.readinessLabel': { kind: 'string' },
      'taxDeadline.blockerCount': { kind: 'number' },
      'taxDeadline.attentionCount': { kind: 'number' },
      'taxDeadline.hasData': { kind: 'boolean' },
      'taxDeadline.overdueCount': { kind: 'number' },
      'taxDeadline.dueSoon7dCount': { kind: 'number' },
      'taxDeadline.blockedCount': { kind: 'number' },
      'taxDeadline.fctOpenCount': { kind: 'number' },
    },
  },
  'finance.stock.low': {
    module: 'finance',
    confidential: false,
    fields: {
      'stockLow.legalEntityId': { kind: 'string' },
      'stockLow.asOfDate': { kind: 'string' },
      'stockLow.itemId': { kind: 'string' },
      'stockLow.itemCode': { kind: 'string' },
      'stockLow.itemName': { kind: 'string' },
      'stockLow.unit': { kind: 'string' },
      'stockLow.bucket': { kind: 'string' },
      'stockLow.bucketLabel': { kind: 'string' },
      'stockLow.leadDays': { kind: 'number' },
      'stockLow.onHand': { kind: 'decimal' },
      'stockLow.dailyOut': { kind: 'decimal' },
      'stockLow.coverDays': { kind: 'number' },
      'stockLow.suggestedQuantity': { kind: 'decimal' },
      'stockLow.hasData': { kind: 'boolean' },
    },
  },
  'finance.fx.revaluation_due': {
    module: 'finance',
    confidential: false,
    fields: {
      'fxReval.legalEntityId': { kind: 'string' },
      'fxReval.asOfDate': { kind: 'string' },
      'fxReval.reportingDate': { kind: 'string' },
      'fxReval.period': { kind: 'string' },
      'fxReval.regime': { kind: 'string' },
      'fxReval.destination': { kind: 'string' },
      'fxReval.destinationLabel': { kind: 'string' },
      'fxReval.currency': { kind: 'string' },
      'fxReval.bookCurrency': { kind: 'string' },
      'fxReval.itemCount': { kind: 'number' },
      'fxReval.arCount': { kind: 'number' },
      'fxReval.apCount': { kind: 'number' },
      'fxReval.arForeignTotal': { kind: 'decimal' },
      'fxReval.apForeignTotal': { kind: 'decimal' },
      'fxReval.arBookTotal': { kind: 'decimal' },
      'fxReval.apBookTotal': { kind: 'decimal' },
      'fxReval.exposureBookTotal': { kind: 'decimal' },
      'fxReval.hasPendingProposal': { kind: 'boolean' },
      'fxReval.truncated': { kind: 'boolean' },
      'fxReval.hasData': { kind: 'boolean' },
    },
  },
  'finance.depreciation.due': {
    module: 'finance',
    confidential: false,
    fields: {
      'depreciation.legalEntityId': { kind: 'string' },
      'depreciation.month': { kind: 'string' },
      'depreciation.reportingDate': { kind: 'string' },
      'depreciation.regime': { kind: 'string' },
      'depreciation.currency': { kind: 'string' },
      'depreciation.periodLocked': { kind: 'boolean' },
      'depreciation.canPrepareProposal': { kind: 'boolean' },
      'depreciation.dueCount': { kind: 'number' },
      'depreciation.postedCount': { kind: 'number' },
      'depreciation.fullyAmortizedCount': { kind: 'number' },
      'depreciation.heldBackCount': { kind: 'number' },
      'depreciation.fixedAssetDueCount': { kind: 'number' },
      'depreciation.prepaidDueCount': { kind: 'number' },
      'depreciation.anomalyCount': { kind: 'number' },
      'depreciation.blockingAnomalyCount': { kind: 'number' },
      'depreciation.warningAnomalyCount': { kind: 'number' },
      'depreciation.dueMonthlyCharge': { kind: 'decimal' },
      'depreciation.fixedDueMonthlyCharge': { kind: 'decimal' },
      'depreciation.prepaidDueMonthlyCharge': { kind: 'decimal' },
      'depreciation.postedThisMonthTotal': { kind: 'decimal' },
      'depreciation.closingNbv': { kind: 'decimal' },
      'depreciation.hasAnomalies': { kind: 'boolean' },
      'depreciation.needsReview': { kind: 'boolean' },
      'depreciation.truncated': { kind: 'boolean' },
      'depreciation.hasData': { kind: 'boolean' },
    },
  },
  'finance.recurring_sales.due': {
    module: 'finance',
    confidential: false,
    fields: {
      'recurringSales.legalEntityId': { kind: 'string' },
      'recurringSales.asOfDate': { kind: 'string' },
      'recurringSales.period': { kind: 'string' },
      'recurringSales.horizonDays': { kind: 'number' },
      'recurringSales.currency': { kind: 'string' },
      'recurringSales.bucket': { kind: 'string' },
      'recurringSales.bucketLabel': { kind: 'string' },
      'recurringSales.activeScheduleCount': { kind: 'number' },
      'recurringSales.pausedScheduleCount': { kind: 'number' },
      'recurringSales.endedScheduleCount': { kind: 'number' },
      'recurringSales.dueTodayCount': { kind: 'number' },
      'recurringSales.dueWithinHorizonCount': { kind: 'number' },
      'recurringSales.dueWithinHorizonTotal': { kind: 'decimal' },
      'recurringSales.unissuedCount': { kind: 'number' },
      'recurringSales.unissuedTotal': { kind: 'decimal' },
      'recurringSales.overdueCount': { kind: 'number' },
      'recurringSales.failedRunCount': { kind: 'number' },
      'recurringSales.needsReview': { kind: 'boolean' },
      'recurringSales.truncated': { kind: 'boolean' },
      'recurringSales.hasData': { kind: 'boolean' },
    },
  },
  'finance.stock_lot.expiring_soon': {
    module: 'finance',
    confidential: false,
    fields: {
      'stockLot.legalEntityId': { kind: 'string' },
      'stockLot.asOfDate': { kind: 'string' },
      'stockLot.period': { kind: 'string' },
      'stockLot.warnDays': { kind: 'number' },
      'stockLot.bucket': { kind: 'string' },
      'stockLot.bucketLabel': { kind: 'string' },
      'stockLot.expiredCount': { kind: 'number' },
      'stockLot.expiringCount': { kind: 'number' },
      'stockLot.totalFlaggedCount': { kind: 'number' },
      'stockLot.needsReview': { kind: 'boolean' },
      'stockLot.hasData': { kind: 'boolean' },
    },
  },
  'finance.fct.unassessed_due': {
    module: 'finance',
    confidential: false,
    fields: {
      'fct.legalEntityId': { kind: 'string' },
      'fct.asOfDate': { kind: 'string' },
      'fct.period': { kind: 'string' },
      'fct.currency': { kind: 'string' },
      'fct.liabilityAccount': { kind: 'string' },
      'fct.bucket': { kind: 'string' },
      'fct.bucketLabel': { kind: 'string' },
      'fct.unassessedCount': { kind: 'number' },
      'fct.unassessedTotalVnd': { kind: 'decimal' },
      'fct.draftCount': { kind: 'number' },
      'fct.postedCount': { kind: 'number' },
      'fct.voidedCount': { kind: 'number' },
      'fct.assessmentCount': { kind: 'number' },
      'fct.assessedBaseVnd': { kind: 'decimal' },
      'fct.citAmountVnd': { kind: 'decimal' },
      'fct.vatAmountVnd': { kind: 'decimal' },
      'fct.totalTaxVnd': { kind: 'decimal' },
      'fct.filingLifecycle': { kind: 'string' },
      'fct.hasReceipt': { kind: 'boolean' },
      'fct.needsReview': { kind: 'boolean' },
      'fct.truncated': { kind: 'boolean' },
      'fct.hasData': { kind: 'boolean' },
    },
  },
  'finance.missing_invoices.detected': {
    module: 'finance',
    confidential: false,
    fields: {
      'missingInvoices.legalEntityId': { kind: 'string' },
      'missingInvoices.asOfDate': { kind: 'string' },
      'missingInvoices.period': { kind: 'string' },
      'missingInvoices.currency': { kind: 'string' },
      'missingInvoices.bucket': { kind: 'string' },
      'missingInvoices.bucketLabel': { kind: 'string' },
      'missingInvoices.missingCount': { kind: 'number' },
      'missingInvoices.missingTotalVnd': { kind: 'decimal' },
      'missingInvoices.missingForeignCount': { kind: 'number' },
      'missingInvoices.missingUnvaluedCount': { kind: 'number' },
      'missingInvoices.amountMismatchCount': { kind: 'number' },
      'missingInvoices.amountMismatchTotalVnd': { kind: 'decimal' },
      'missingInvoices.amountMismatchForeignCount': { kind: 'number' },
      'missingInvoices.inInboxCount': { kind: 'number' },
      'missingInvoices.voidInLudyCount': { kind: 'number' },
      'missingInvoices.portalInvoiceCount': { kind: 'number' },
      'missingInvoices.matchedCount': { kind: 'number' },
      'missingInvoices.totalFlaggedCount': { kind: 'number' },
      'missingInvoices.hasSkippedRows': { kind: 'boolean' },
      'missingInvoices.needsReview': { kind: 'boolean' },
      'missingInvoices.truncated': { kind: 'boolean' },
      'missingInvoices.hasData': { kind: 'boolean' },
    },
  },
  'finance.document_request.overdue': {
    module: 'finance',
    confidential: false,
    fields: {
      'documentRequest.legalEntityId': { kind: 'string' },
      'documentRequest.asOfDate': { kind: 'string' },
      'documentRequest.period': { kind: 'string' },
      'documentRequest.bucket': { kind: 'string' },
      'documentRequest.bucketLabel': { kind: 'string' },
      'documentRequest.bucketRequestCount': { kind: 'number' },
      'documentRequest.overdueRequestCount': { kind: 'number' },
      'documentRequest.bucketD1to3Count': { kind: 'number' },
      'documentRequest.bucketD4to7Count': { kind: 'number' },
      'documentRequest.bucketD8PlusCount': { kind: 'number' },
      'documentRequest.openItemCount': { kind: 'number' },
      'documentRequest.pendingItemCount': { kind: 'number' },
      'documentRequest.receivedItemCount': { kind: 'number' },
      'documentRequest.receivedPendingReviewCount': { kind: 'number' },
      'documentRequest.reminderDueCount': { kind: 'number' },
      'documentRequest.hasActiveLinkCount': { kind: 'number' },
      'documentRequest.channelEmailCount': { kind: 'number' },
      'documentRequest.channelLinkCount': { kind: 'number' },
      'documentRequest.channelZaloCopyCount': { kind: 'number' },
      'documentRequest.maxDaysOverdue': { kind: 'number' },
      'documentRequest.oldestDueDate': { kind: 'string' },
      'documentRequest.needsReview': { kind: 'boolean' },
      'documentRequest.hasData': { kind: 'boolean' },
    },
  },
  'finance.balance_confirmation.disputed_unhandled': {
    module: 'finance',
    confidential: false,
    fields: {
      'balanceConfirmation.legalEntityId': { kind: 'string' },
      'balanceConfirmation.asOfDate': { kind: 'string' },
      'balanceConfirmation.period': { kind: 'string' },
      'balanceConfirmation.bucket': { kind: 'string' },
      'balanceConfirmation.bucketLabel': { kind: 'string' },
      'balanceConfirmation.bucketRequestCount': { kind: 'number' },
      'balanceConfirmation.disputedTotalCount': { kind: 'number' },
      'balanceConfirmation.triageFailedCount': { kind: 'number' },
      'balanceConfirmation.triagePendingStaleCount': { kind: 'number' },
      'balanceConfirmation.disputedD4to7Count': { kind: 'number' },
      'balanceConfirmation.disputedD8PlusCount': { kind: 'number' },
      'balanceConfirmation.triageCompletedCount': { kind: 'number' },
      'balanceConfirmation.direction131Count': { kind: 'number' },
      'balanceConfirmation.direction331Count': { kind: 'number' },
      'balanceConfirmation.maxDaysDisputed': { kind: 'number' },
      'balanceConfirmation.oldestRespondedDate': { kind: 'string' },
      'balanceConfirmation.needsReview': { kind: 'boolean' },
      'balanceConfirmation.hasData': { kind: 'boolean' },
    },
  },
  'finance.einvoice_notice.pending_followup': {
    module: 'finance',
    confidential: false,
    fields: {
      'einvoiceNotice.legalEntityId': { kind: 'string' },
      'einvoiceNotice.asOfDate': { kind: 'string' },
      'einvoiceNotice.period': { kind: 'string' },
      'einvoiceNotice.bucket': { kind: 'string' },
      'einvoiceNotice.bucketLabel': { kind: 'string' },
      'einvoiceNotice.bucketNoticeCount': { kind: 'number' },
      'einvoiceNotice.pendingTotalCount': { kind: 'number' },
      'einvoiceNotice.buyerNoticeTodoCount': { kind: 'number' },
      'einvoiceNotice.buyerNoticeMailLinkedCount': { kind: 'number' },
      'einvoiceNotice.formTodoCount': { kind: 'number' },
      'einvoiceNotice.bothTodoCount': { kind: 'number' },
      'einvoiceNotice.fieldBuyerNameCount': { kind: 'number' },
      'einvoiceNotice.fieldBuyerAddressCount': { kind: 'number' },
      'einvoiceNotice.fieldAmountInWordsCount': { kind: 'number' },
      'einvoiceNotice.bucketD1to3Count': { kind: 'number' },
      'einvoiceNotice.bucketD4to7Count': { kind: 'number' },
      'einvoiceNotice.bucketD8PlusCount': { kind: 'number' },
      'einvoiceNotice.maxDaysPending': { kind: 'number' },
      'einvoiceNotice.oldestCreatedDate': { kind: 'string' },
      'einvoiceNotice.needsReview': { kind: 'boolean' },
      'einvoiceNotice.hasData': { kind: 'boolean' },
    },
  },
  'finance.misa_amis_push.attention_needed': {
    module: 'finance',
    confidential: false,
    fields: {
      'misaAmisPush.legalEntityId': { kind: 'string' },
      'misaAmisPush.asOfDate': { kind: 'string' },
      'misaAmisPush.period': { kind: 'string' },
      'misaAmisPush.bucket': { kind: 'string' },
      'misaAmisPush.bucketLabel': { kind: 'string' },
      'misaAmisPush.bucketPushCount': { kind: 'number' },
      'misaAmisPush.attentionTotalCount': { kind: 'number' },
      'misaAmisPush.ambiguousOver3dCount': { kind: 'number' },
      'misaAmisPush.sentOver24hCount': { kind: 'number' },
      'misaAmisPush.failedOrRefusedCount': { kind: 'number' },
      'misaAmisPush.failedCount': { kind: 'number' },
      'misaAmisPush.refusedCount': { kind: 'number' },
      'misaAmisPush.stuckQueuedOrSendingCount': { kind: 'number' },
      'misaAmisPush.stuckQueuedCount': { kind: 'number' },
      'misaAmisPush.stuckSendingCount': { kind: 'number' },
      'misaAmisPush.cashVoucherCount': { kind: 'number' },
      'misaAmisPush.purchaseDocumentCount': { kind: 'number' },
      'misaAmisPush.salesDocumentCount': { kind: 'number' },
      'misaAmisPush.maxDaysPending': { kind: 'number' },
      'misaAmisPush.oldestPendingDate': { kind: 'string' },
      'misaAmisPush.needsReview': { kind: 'boolean' },
      'misaAmisPush.hasData': { kind: 'boolean' },
    },
  },
  'finance.bank_feed.sync_attention': {
    module: 'finance',
    confidential: false,
    fields: {
      'bankFeed.legalEntityId': { kind: 'string' },
      'bankFeed.asOfDate': { kind: 'string' },
      'bankFeed.period': { kind: 'string' },
      'bankFeed.bucket': { kind: 'string' },
      'bankFeed.bucketLabel': { kind: 'string' },
      'bankFeed.bucketAccountCount': { kind: 'number' },
      'bankFeed.attentionTotalCount': { kind: 'number' },
      'bankFeed.actionRequiredCount': { kind: 'number' },
      'bankFeed.connectionInactiveCount': { kind: 'number' },
      'bankFeed.credentialsCount': { kind: 'number' },
      'bankFeed.clockCount': { kind: 'number' },
      'bankFeed.configCount': { kind: 'number' },
      'bankFeed.badPageCount': { kind: 'number' },
      'bankFeed.tooManyLinesCount': { kind: 'number' },
      'bankFeed.transientFailureCount': { kind: 'number' },
      'bankFeed.rateLimitedCount': { kind: 'number' },
      'bankFeed.upstreamCount': { kind: 'number' },
      'bankFeed.staleOrNeverSyncedCount': { kind: 'number' },
      'bankFeed.staleSyncedCount': { kind: 'number' },
      'bankFeed.neverSyncedCount': { kind: 'number' },
      'bankFeed.maxDaysStale': { kind: 'number' },
      'bankFeed.oldestPendingDate': { kind: 'string' },
      'bankFeed.needsReview': { kind: 'boolean' },
      'bankFeed.hasData': { kind: 'boolean' },
    },
  },
  'finance.einvoice_draft.stuck_or_failed': {
    module: 'finance',
    confidential: false,
    fields: {
      'einvoiceDraft.legalEntityId': { kind: 'string' },
      'einvoiceDraft.asOfDate': { kind: 'string' },
      'einvoiceDraft.period': { kind: 'string' },
      'einvoiceDraft.bucket': { kind: 'string' },
      'einvoiceDraft.bucketLabel': { kind: 'string' },
      'einvoiceDraft.bucketDraftCount': { kind: 'number' },
      'einvoiceDraft.attentionTotalCount': { kind: 'number' },
      'einvoiceDraft.failedOrRejectedCount': { kind: 'number' },
      'einvoiceDraft.failedCount': { kind: 'number' },
      'einvoiceDraft.rejectedCount': { kind: 'number' },
      'einvoiceDraft.releasedWithErrorCount': { kind: 'number' },
      'einvoiceDraft.stuckSubmittingOrPendingCount': { kind: 'number' },
      'einvoiceDraft.stuckSubmittingCount': { kind: 'number' },
      'einvoiceDraft.stuckPendingCount': { kind: 'number' },
      'einvoiceDraft.issuedMissingFilesCount': { kind: 'number' },
      'einvoiceDraft.missingXmlCount': { kind: 'number' },
      'einvoiceDraft.missingPdfCount': { kind: 'number' },
      'einvoiceDraft.maxDaysPending': { kind: 'number' },
      'einvoiceDraft.oldestPendingDate': { kind: 'string' },
      'einvoiceDraft.needsReview': { kind: 'boolean' },
      'einvoiceDraft.hasData': { kind: 'boolean' },
    },
  },
  'finance.stock_count.draft_overdue': {
    module: 'finance',
    confidential: false,
    fields: {
      'stockCount.legalEntityId': { kind: 'string' },
      'stockCount.asOfDate': { kind: 'string' },
      'stockCount.period': { kind: 'string' },
      'stockCount.bucket': { kind: 'string' },
      'stockCount.bucketLabel': { kind: 'string' },
      'stockCount.bucketDraftCount': { kind: 'number' },
      'stockCount.attentionTotalCount': { kind: 'number' },
      'stockCount.overdue30dCount': { kind: 'number' },
      'stockCount.overdue14dCount': { kind: 'number' },
      'stockCount.overdue7dCount': { kind: 'number' },
      'stockCount.priorMonthDraftCount': { kind: 'number' },
      'stockCount.priorMonthTotalCount': { kind: 'number' },
      'stockCount.closedMonthDraftCount': { kind: 'number' },
      'stockCount.maxDaysOld': { kind: 'number' },
      'stockCount.oldestCountDate': { kind: 'string' },
      'stockCount.needsReview': { kind: 'boolean' },
      'stockCount.hasData': { kind: 'boolean' },
    },
  },
  'finance.disbursement_batch.attention_needed': {
    module: 'finance',
    confidential: false,
    fields: {
      'disbursementBatch.legalEntityId': { kind: 'string' },
      'disbursementBatch.asOfDate': { kind: 'string' },
      'disbursementBatch.period': { kind: 'string' },
      'disbursementBatch.bucket': { kind: 'string' },
      'disbursementBatch.bucketLabel': { kind: 'string' },
      'disbursementBatch.bucketBatchCount': { kind: 'number' },
      'disbursementBatch.bucketTotalVnd': { kind: 'decimal' },
      'disbursementBatch.attentionTotalCount': { kind: 'number' },
      'disbursementBatch.attentionTotalVnd': { kind: 'decimal' },
      'disbursementBatch.ambiguousCount': { kind: 'number' },
      'disbursementBatch.ambiguousTotalVnd': { kind: 'decimal' },
      'disbursementBatch.failedCount': { kind: 'number' },
      'disbursementBatch.failedTotalVnd': { kind: 'decimal' },
      'disbursementBatch.partialCount': { kind: 'number' },
      'disbursementBatch.partialTotalVnd': { kind: 'decimal' },
      'disbursementBatch.stuckQueuedCount': { kind: 'number' },
      'disbursementBatch.stuckSubmittingCount': { kind: 'number' },
      'disbursementBatch.stuckTotalCount': { kind: 'number' },
      'disbursementBatch.stuckTotalVnd': { kind: 'decimal' },
      'disbursementBatch.maxHoursWaiting': { kind: 'number' },
      'disbursementBatch.oldestBatchDate': { kind: 'string' },
      'disbursementBatch.needsReview': { kind: 'boolean' },
      'disbursementBatch.hasData': { kind: 'boolean' },
    },
  },
  'projects.task.created': {
    module: 'projects',
    confidential: false,
    fields: {
      'task.id': { kind: 'string' },
      'task.projectId': { kind: 'string' },
      'task.priority': { kind: 'string' },
      'task.issueType': { kind: 'string' },
      'task.status': { kind: 'string' },
      'task.assigneeUserId': { kind: 'string' },
    },
  },
  'projects.cycle.completed': {
    module: 'projects',
    confidential: false,
    fields: {
      'cycle.id': { kind: 'string' },
      'cycle.projectId': { kind: 'string' },
      'cycle.completedCount': { kind: 'number' },
      'cycle.totalCount': { kind: 'number' },
    },
  },
  'projects.budget.threshold_crossed': {
    module: 'projects',
    confidential: false,
    fields: {
      'budget.projectId': { kind: 'string' },
      'budget.usedPercent': { kind: 'number' },
      'budget.costAlertTier': { kind: 'string' },
      'budget.currency': { kind: 'string' },
    },
  },
  'meetings.minutes.published': {
    module: 'meetings',
    confidential: true,
    fields: {
      'meeting.id': { kind: 'string' },
      'meeting.actionItemCount': { kind: 'number' },
      'meeting.hasDeal': { kind: 'boolean' },
      'meeting.hasProject': { kind: 'boolean' },
      'meeting.visibility': { kind: 'string' },
    },
  },
  'hr.leave.approved': {
    module: 'hr',
    confidential: false,
    fields: {
      'leave.id': { kind: 'string' },
      'leave.employeeId': { kind: 'string' },
      'leave.daysCount': { kind: 'number' },
      'leave.kind': { kind: 'string' },
      'leave.departmentId': { kind: 'string' },
      'leave.legalEntityId': { kind: 'string' },
    },
  },
  'hr.approval.waiting': {
    module: 'hr',
    confidential: true,
    fields: {
      'approval.requestKind': { kind: 'string' },
      'approval.legalEntityId': { kind: 'string' },
    },
  },
  'hr.payslip.published': {
    module: 'hr',
    confidential: true,
    fields: {
      'payroll.runId': { kind: 'string' },
      'payroll.period': { kind: 'string' },
      'payroll.legalEntityId': { kind: 'string' },
    },
  },
  'hr.probation.ending_soon': {
    module: 'hr',
    confidential: false,
    fields: {
      'probation.employeeId': { kind: 'string' },
      'probation.employmentId': { kind: 'string' },
      'probation.legalEntityId': { kind: 'string' },
      'probation.dueDate': { kind: 'string' },
      'probation.daysLeft': { kind: 'number' },
      'probation.daysLeftBucket': { kind: 'string' },
      'probation.latestDecision': { kind: 'string' },
    },
  },
  'hr.contract.expiring_soon': {
    module: 'hr',
    confidential: false,
    fields: {
      'contract.employeeId': { kind: 'string' },
      'contract.employmentId': { kind: 'string' },
      'contract.legalEntityId': { kind: 'string' },
      'contract.contractType': { kind: 'string' },
      'contract.termMonths': { kind: 'number' },
      'contract.dueDate': { kind: 'string' },
      'contract.daysLeft': { kind: 'number' },
      'contract.daysLeftBucket': { kind: 'string' },
      'contract.fixedTermSequence': { kind: 'number' },
      'contract.consecutiveFixedTermCount': { kind: 'number' },
      'contract.art20CapReached': { kind: 'boolean' },
    },
  },
  'hr.journey.overdue': {
    module: 'hr',
    confidential: true,
    fields: {
      'journey.journeyItemId': { kind: 'string' },
      'journey.legalEntityId': { kind: 'string' },
      'journey.journeyKind': { kind: 'string' },
      'journey.milestone': { kind: 'string' },
      'journey.ownerRole': { kind: 'string' },
      'journey.daysOverdue': { kind: 'number' },
      'journey.bucket': { kind: 'string' },
    },
  },
  'hr.overtime.cap_warning': {
    module: 'hr',
    confidential: true,
    fields: {
      'overtime.legalEntityId': { kind: 'string' },
      'overtime.periodMonth': { kind: 'string' },
      'overtime.annualCapHours': { kind: 'number' },
      'overtime.nearMonthlyCount': { kind: 'number' },
      'overtime.overMonthlyCount': { kind: 'number' },
      'overtime.nearAnnualCount': { kind: 'number' },
      'overtime.overAnnualCount': { kind: 'number' },
      'overtime.overDaily12hCount': { kind: 'number' },
      'overtime.bucket': { kind: 'string' },
    },
  },
  'hr.shift.staffing_gap': {
    module: 'hr',
    confidential: true,
    fields: {
      'staffingGap.legalEntityId': { kind: 'string' },
      'staffingGap.dateFrom': { kind: 'string' },
      'staffingGap.dateTo': { kind: 'string' },
      'staffingGap.criticalCount': { kind: 'number' },
      'staffingGap.warnCount': { kind: 'number' },
      'staffingGap.totalGaps': { kind: 'number' },
      'staffingGap.bucket': { kind: 'string' },
    },
  },
  'hr.leave.carryover_expiring': {
    module: 'hr',
    confidential: true,
    fields: {
      'leaveCarryover.legalEntityId': { kind: 'string' },
      'leaveCarryover.toYear': { kind: 'number' },
      'leaveCarryover.expiringSoonCount': { kind: 'number' },
      'leaveCarryover.expiredUnprocessedCount': { kind: 'number' },
      'leaveCarryover.totalAtRiskCount': { kind: 'number' },
      'leaveCarryover.earliestExpiryOn': { kind: 'string' },
      'leaveCarryover.bucket': { kind: 'string' },
    },
  },
  'hr.compliance_doc.expiring_soon': {
    module: 'hr',
    confidential: true,
    fields: {
      'complianceDoc.legalEntityId': { kind: 'string' },
      'complianceDoc.expiredCertCount': { kind: 'number' },
      'complianceDoc.expiringCertCount': { kind: 'number' },
      'complianceDoc.expiredDocCount': { kind: 'number' },
      'complianceDoc.expiringDocCount': { kind: 'number' },
      'complianceDoc.missingMandatoryDocCount': { kind: 'number' },
      'complianceDoc.bucket': { kind: 'string' },
    },
  },
  'kernel.conversation.inbound_recorded': {
    module: 'crm',
    confidential: false,
    fields: {
      'conversation.id': { kind: 'string' },
      'conversation.provider': { kind: 'string' },
      'conversation.kind': { kind: 'string' },
      'conversation.isUnassigned': { kind: 'boolean' },
      'conversation.isFirstMessage': { kind: 'boolean' },
      'party.id': { kind: 'string' },
      'party.kind': { kind: 'string' },
    },
  },
  'kernel.proposal.original_flagged': {
    module: 'finance',
    confidential: false,
    fields: {
      'original.proposalId': { kind: 'string' },
      'original.fileId': { kind: 'string' },
      'original.legalEntityId': { kind: 'string' },
      'original.differs': { kind: 'boolean' },
      'original.signature': { kind: 'string' },
      'original.needsReview': { kind: 'boolean' },
    },
  },
  'social.variant.outperforming': {
    module: 'social',
    confidential: false,
    fields: {
      'variant.id': { kind: 'string' },
      'variant.provider': { kind: 'string' },
      'variant.postId': { kind: 'string' },
      'variant.ratio': { kind: 'number' },
    },
  },
  'schedule.cron': {
    module: 'kernel',
    confidential: false,
    fields: {
      'schedule.weekday': { kind: 'number' },
      'schedule.dayOfMonth': { kind: 'number' },
      'schedule.hour': { kind: 'number' },
    },
  },
};

export const MONTH_END_WINDOW_KEYS = ['d15', 'd7', 'd3', 'd1', 'd0', 'post_end'] as const;
export type MonthEndWindowKey = (typeof MONTH_END_WINDOW_KEYS)[number];

export interface MonthEndWindowMatch {
  readonly period: string;
  readonly monthFrom: string;
  readonly monthNext: string;
  readonly monthEndDate: string;
  readonly daysUntilEnd: number;
  readonly window: MonthEndWindowKey;
}

const MONTH_END_DATE_ISO_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_END_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function clampMonthEndOffsetDays(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(Math.floor(value), 15));
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function monthEndWindowBucket(daysUntilEnd: number): MonthEndWindowKey {
  if (daysUntilEnd < 0) return 'post_end';
  if (daysUntilEnd === 0) return 'd0';
  if (daysUntilEnd === 1) return 'd1';
  if (daysUntilEnd <= 3) return 'd3';
  if (daysUntilEnd <= 7) return 'd7';
  return 'd15';
}

export function formatMonthEndWindowLabel(
  daysUntilEnd: number,
  language: 'vi' | 'en' = 'vi',
): string {
  const days = Math.trunc(daysUntilEnd);
  if (days > 0) {
    return language === 'en'
      ? `${days} ${days === 1 ? 'day' : 'days'} left`
      : `còn ${days} ngày`;
  }
  if (days === 0) {
    return language === 'en' ? 'month end' : 'cuối kỳ';
  }
  return language === 'en' ? 'post month end' : 'sau cuối kỳ';
}

export function monthEndPeriodBounds(
  periodYm: string,
  todayIso: string,
): MonthEndWindowMatch | null {
  const pm = MONTH_END_PERIOD_RE.exec(periodYm);
  const tm = MONTH_END_DATE_ISO_RE.exec(todayIso);
  if (!pm || !tm) return null;
  const pYear = Number(pm[1]);
  const pMonth = Number(pm[2]);
  const tYear = Number(tm[1]);
  const tMonth = Number(tm[2]);
  const tDay = Number(tm[3]);

  const monthStart = new Date(Date.UTC(pYear, pMonth - 1, 1));
  const nextMonthStart = new Date(Date.UTC(pYear, pMonth, 1));
  const monthEnd = new Date(Date.UTC(pYear, pMonth, 0));
  const todayUtc = new Date(Date.UTC(tYear, tMonth - 1, tDay));
  if (
    todayUtc.getUTCFullYear() !== tYear ||
    todayUtc.getUTCMonth() !== tMonth - 1 ||
    todayUtc.getUTCDate() !== tDay
  ) {
    return null;
  }

  const daysUntilEnd = Math.round((monthEnd.getTime() - todayUtc.getTime()) / 86_400_000);
  return {
    period: periodYm,
    monthFrom: formatUtcDate(monthStart),
    monthNext: formatUtcDate(nextMonthStart),
    monthEndDate: formatUtcDate(monthEnd),
    daysUntilEnd,
    window: monthEndWindowBucket(daysUntilEnd),
  };
}

export function evaluateMonthEndWindow(
  todayIso: string,
  config?: { readonly leadDays?: unknown; readonly graceDaysAfter?: unknown },
): MonthEndWindowMatch[] {
  const tm = MONTH_END_DATE_ISO_RE.exec(todayIso);
  if (!tm) return [];
  const tYear = Number(tm[1]);
  const tMonth = Number(tm[2]);
  const tDay = Number(tm[3]);
  const todayUtc = new Date(Date.UTC(tYear, tMonth - 1, tDay));
  if (
    todayUtc.getUTCFullYear() !== tYear ||
    todayUtc.getUTCMonth() !== tMonth - 1 ||
    todayUtc.getUTCDate() !== tDay
  ) {
    return [];
  }

  const leadDays = clampMonthEndOffsetDays(config?.leadDays, 5);
  const graceDaysAfter = clampMonthEndOffsetDays(config?.graceDaysAfter, 5);
  const matches: MonthEndWindowMatch[] = [];

  const currentPeriod = `${tYear}-${String(tMonth).padStart(2, '0')}`;
  const current = monthEndPeriodBounds(currentPeriod, todayIso);
  if (current && current.daysUntilEnd >= 0 && current.daysUntilEnd <= leadDays) {
    matches.push(current);
  }

  if (graceDaysAfter > 0 && tDay <= graceDaysAfter) {
    const prevDate = new Date(Date.UTC(tYear, tMonth - 2, 1));
    const prevPeriod = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    const prev = monthEndPeriodBounds(prevPeriod, todayIso);
    if (prev && prev.daysUntilEnd < 0 && -prev.daysUntilEnd <= graceDaysAfter) {
      matches.push(prev);
    }
  }

  return matches;
}

export const TAX_DEADLINE_BUCKET_KEYS = ['d14', 'd7', 'd3', 'd1', 'overdue'] as const;
export type TaxDeadlineBucketKey = (typeof TAX_DEADLINE_BUCKET_KEYS)[number];
// Bound scheduled/dry-run overdue emissions to 89 days past due so they stay strictly inside
// automation_flow_run's 90-day retention window and never re-fire after pruning.
export const TAX_DEADLINE_MAX_OVERDUE_DAYS = 89;

export function taxDeadlineBucket(daysLeft: number): TaxDeadlineBucketKey | null {
  if (!Number.isFinite(daysLeft)) return null;
  const days = Math.trunc(daysLeft);
  if (days < 0) return 'overdue';
  if (days <= 1) return 'd1';
  if (days <= 3) return 'd3';
  if (days <= 7) return 'd7';
  if (days <= 14) return 'd14';
  return null;
}

export function formatTaxDeadlineBucketLabel(
  bucket: TaxDeadlineBucketKey,
  daysLeft: number,
  language: 'vi' | 'en' = 'vi',
): string {
  const days = Math.trunc(daysLeft);
  if (bucket === 'overdue' || days < 0) {
    const absDays = Math.abs(days);
    return language === 'en'
      ? `overdue ${absDays} ${absDays === 1 ? 'day' : 'days'}`
      : `quá hạn ${absDays} ngày`;
  }
  if (days === 0) {
    return language === 'en' ? 'due today' : 'hạn hôm nay';
  }
  return language === 'en'
    ? `due in ${days} ${days === 1 ? 'day' : 'days'}`
    : `còn ${days} ngày`;
}

// Match modules/sign/src/pulse.ts (SIGN_STUCK_VIEWED_HOURS = 48) and modules/sign/src/queries.ts.
export const SIGN_STUCK_VIEWED_HOURS = 48;
export const SIGN_STUCK_VIEWED_MS = SIGN_STUCK_VIEWED_HOURS * 3_600_000;

export const SIGN_ATTENTION_REASONS = ['declined', 'change_request_open', 'stuck_viewed'] as const;
export type SignAttentionReason = (typeof SIGN_ATTENTION_REASONS)[number];

const SIGN_ATTENTION_REASON_SET: ReadonlySet<string> = new Set(SIGN_ATTENTION_REASONS);
const SIGN_ATTENTION_BUCKET_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export function normalizeSignAttentionReason(raw: unknown): SignAttentionReason | null {
  if (typeof raw === 'string' && SIGN_ATTENTION_REASON_SET.has(raw)) {
    return raw as SignAttentionReason;
  }
  return null;
}

export function normalizeSignAttentionBucket(raw: unknown): string | null {
  if (typeof raw === 'string' && SIGN_ATTENTION_BUCKET_RE.test(raw)) {
    return raw;
  }
  return null;
}

export const PAYABLE_OVERDUE_BUCKET_KEYS = [
  'overdue_1_30',
  'overdue_31_60',
  'overdue_61_90',
  'overdue_over_90',
] as const;
export type PayableOverdueBucketKey = (typeof PAYABLE_OVERDUE_BUCKET_KEYS)[number];

export function formatPayableOverdueBucketLabel(
  bucket: PayableOverdueBucketKey,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    switch (bucket) {
      case 'overdue_1_30':
        return '1-30 days overdue';
      case 'overdue_31_60':
        return '31-60 days overdue';
      case 'overdue_61_90':
        return '61-90 days overdue';
      case 'overdue_over_90':
        return 'over 90 days overdue';
    }
  }
  switch (bucket) {
    case 'overdue_1_30':
      return 'quá hạn 1-30 ngày';
    case 'overdue_31_60':
      return 'quá hạn 31-60 ngày';
    case 'overdue_61_90':
      return 'quá hạn 61-90 ngày';
    case 'overdue_over_90':
      return 'quá hạn trên 90 ngày';
  }
}

export const ADVANCE_OVERDUE_BUCKET_KEYS = [
  '31_60',
  '61_90',
  'over_90',
] as const;
export type AdvanceOverdueBucketKey = (typeof ADVANCE_OVERDUE_BUCKET_KEYS)[number];

export function advanceOverdueBucket(daysOpen: number): AdvanceOverdueBucketKey | null {
  if (!Number.isFinite(daysOpen) || daysOpen <= 30) return null;
  if (daysOpen <= 60) return '31_60';
  if (daysOpen <= 90) return '61_90';
  return 'over_90';
}

export function formatAdvanceOverdueBucketLabel(
  bucket: AdvanceOverdueBucketKey,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    switch (bucket) {
      case '31_60':
        return 'open 31-60 days';
      case '61_90':
        return 'open 61-90 days';
      case 'over_90':
        return 'open over 90 days';
    }
  }
  switch (bucket) {
    case '31_60':
      return 'đã mở 31-60 ngày';
    case '61_90':
      return 'đã mở 61-90 ngày';
    case 'over_90':
      return 'đã mở trên 90 ngày';
  }
}

export const BANK_BALANCE_DRIFT_BUCKET_KEYS = [
  'minor',
  'moderate',
  'major',
  'critical',
] as const;
export type BankBalanceDriftBucketKey = (typeof BANK_BALANCE_DRIFT_BUCKET_KEYS)[number];

export const STOCK_LOW_BUCKET_KEYS = [
  'out_of_stock',
  'critical',
  'low',
  'warning',
] as const;
export type StockLowBucketKey = (typeof STOCK_LOW_BUCKET_KEYS)[number];

export function stockLowBucket(coverDays: number, onHand: string): StockLowBucketKey {
  if (new Decimal(onHand).lessThanOrEqualTo(0)) return 'out_of_stock';
  if (coverDays <= 3) return 'critical';
  if (coverDays <= 7) return 'low';
  return 'warning';
}

export function formatStockLowBucketLabel(
  bucket: StockLowBucketKey,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    switch (bucket) {
      case 'out_of_stock':
        return 'out of stock (0 days left)';
      case 'critical':
        return 'critical (1-3 days left)';
      case 'low':
        return 'low (4-7 days left)';
      case 'warning':
        return 'warning (within lead time)';
    }
  }
  switch (bucket) {
    case 'out_of_stock':
      return 'hết hàng (0 ngày)';
    case 'critical':
      return 'nguy cấp (còn 1-3 ngày)';
    case 'low':
      return 'sắp hết (còn 4-7 ngày)';
    case 'warning':
      return 'cảnh báo (trong thời gian giao hàng)';
  }
}

export const FX_REVALUATION_DESTINATIONS = [
  'tt133_413_net',
  'tt99_direct',
  'intl_direct',
] as const;
export type FxRevaluationDestination = (typeof FX_REVALUATION_DESTINATIONS)[number];

export function formatFxRevaluationDestinationLabel(
  destination: FxRevaluationDestination,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    switch (destination) {
      case 'tt133_413_net':
        return 'TT133 via 413 net then 515/635';
      case 'tt99_direct':
        return 'TT99 direct to 515/635';
      case 'intl_direct':
        return 'direct to 7050/7150';
    }
  }
  switch (destination) {
    case 'tt133_413_net':
      return 'TT133 qua TK 413 bù trừ rồi 515/635';
    case 'tt99_direct':
      return 'TT99 trực tiếp vào 515/635';
    case 'intl_direct':
      return 'trực tiếp vào 7050/7150';
  }
}

export function bankBalanceDriftBucket(
  difference: string,
  currency: string = 'VND',
): BankBalanceDriftBucketKey {
  const absDiff = new Decimal(difference).abs();
  const isVnd = currency.trim().toUpperCase() === 'VND';
  const [t1, t2, t3] = isVnd
    ? ['1000000', '10000000', '100000000']
    : ['100', '1000', '10000'];
  if (absDiff.lessThan(t1)) return 'minor';
  if (absDiff.lessThan(t2)) return 'moderate';
  if (absDiff.lessThan(t3)) return 'major';
  return 'critical';
}

export function formatBankBalanceDriftBucketLabel(
  bucket: BankBalanceDriftBucketKey,
  language: 'vi' | 'en' = 'vi',
  currency: string = 'VND',
): string {
  const code = currency.trim().toUpperCase() || 'VND';
  const isVnd = code === 'VND';
  if (language === 'en') {
    if (isVnd) {
      switch (bucket) {
        case 'minor':
          return 'minor (< 1M VND)';
        case 'moderate':
          return 'moderate (1M-10M VND)';
        case 'major':
          return 'major (10M-100M VND)';
        case 'critical':
          return 'critical (>= 100M VND)';
      }
    }
    switch (bucket) {
      case 'minor':
        return `minor (< 100 ${code})`;
      case 'moderate':
        return `moderate (100-1,000 ${code})`;
      case 'major':
        return `major (1,000-10,000 ${code})`;
      case 'critical':
        return `critical (>= 10,000 ${code})`;
    }
  }
  if (isVnd) {
    switch (bucket) {
      case 'minor':
        return 'nhỏ (< 1 triệu VND)';
      case 'moderate':
        return 'vừa (1-10 triệu VND)';
      case 'major':
        return 'lớn (10-100 triệu VND)';
      case 'critical':
        return 'rất lớn (>= 100 triệu VND)';
    }
  }
  switch (bucket) {
    case 'minor':
      return `nhỏ (< 100 ${code})`;
    case 'moderate':
      return `vừa (100-1.000 ${code})`;
    case 'major':
      return `lớn (1.000-10.000 ${code})`;
    case 'critical':
      return `rất lớn (>= 10.000 ${code})`;
  }
}

export function formatBankBalanceLikelyCauseLabel(
  cause: string,
  language: 'vi' | 'en' = 'vi',
): string {
  if (language === 'en') {
    switch (cause) {
      case 'manual_voucher':
        return 'manual voucher posted without linked bank line';
      case 'duplicate_import':
        return 'possible duplicate imported statement lines';
      case 'missing_statement_page':
        return 'gap in statement running balance chain';
      default:
        return 'needs manual reconciliation';
    }
  }
  switch (cause) {
    case 'manual_voucher':
      return 'chứng từ nhập tay chưa gắn dòng sao kê';
    case 'duplicate_import':
      return 'nghi trùng dòng sao kê khi nhập';
    case 'missing_statement_page':
      return 'đứt gãy chuỗi số dư lũy kế trên sao kê';
    default:
      return 'cần đối chiếu thủ công';
  }
}

export interface NormalizedTriggerRef {
  readonly eventType: FlowTriggerEvent;
  readonly recordId: string | null;
  readonly ids: Readonly<Record<string, string | null>>;
  readonly scalars: Readonly<Record<string, string | number | boolean | null>>;
}

function readUuid(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)) {
      return val.toLowerCase();
    }
  }
  return null;
}

function readStr(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0 && val.length <= 128) return val;
  }
  return null;
}

function readNum(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim())) {
      const n = Number(val.trim());
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function readBool(obj: Record<string, unknown>, ...keys: string[]): boolean | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
  }
  return null;
}

export function normalizeTriggerEvent(
  eventType: FlowTriggerEvent,
  rawPayload: Record<string, unknown>,
): NormalizedTriggerRef {
  switch (eventType) {
    case 'crm.deal.won': {
      const dealId = readUuid(rawPayload, 'dealId', 'deal_id');
      const partyId = readUuid(rawPayload, 'partyId', 'party_id');
      return { eventType, recordId: dealId, ids: { dealId, partyId }, scalars: {} };
    }
    case 'crm.deal.stage_changed': {
      const dealId = readUuid(rawPayload, 'dealId', 'deal_id');
      const partyId = readUuid(rawPayload, 'partyId', 'party_id');
      const toStageId = readUuid(rawPayload, 'toStageId', 'to_stage_id', 'stageId', 'stage_id');
      const fromStageId = readUuid(rawPayload, 'fromStageId', 'from_stage_id');
      const stageKind = readStr(rawPayload, 'stageKind', 'stage_kind');
      return {
        eventType,
        recordId: dealId,
        ids: { dealId, partyId, stageId: toStageId, toStageId, fromStageId },
        scalars: { stageKind },
      };
    }
    case 'crm.quote.accepted': {
      const quoteId = readUuid(rawPayload, 'quoteId', 'quote_id');
      const dealId = readUuid(rawPayload, 'dealId', 'deal_id');
      const partyId = readUuid(rawPayload, 'partyId', 'party_id');
      const salesOrderId = readUuid(rawPayload, 'salesOrderId', 'sales_order_id');
      return { eventType, recordId: quoteId, ids: { quoteId, dealId, partyId, salesOrderId }, scalars: {} };
    }
    case 'crm.booking.scheduled':
    case 'crm.booking.cancelled': {
      const bookingId = readUuid(rawPayload, 'bookingId', 'booking_id');
      const by = readStr(rawPayload, 'by');
      return { eventType, recordId: bookingId, ids: { bookingId }, scalars: { by } };
    }
    case 'crm.deal.stale': {
      const dealId = readUuid(rawPayload, 'dealId', 'deal_id');
      const staleDays = readNum(rawPayload, 'staleDays', 'stale_days');
      return { eventType, recordId: dealId, ids: { dealId }, scalars: { staleDays } };
    }
    case 'sign.envelope.completed':
    case 'sign.envelope.expiring_soon': {
      const envelopeId = readUuid(rawPayload, 'envelopeId', 'envelope_id');
      const sourceId = readUuid(rawPayload, 'sourceId', 'source_id');
      const sourceKind = readStr(rawPayload, 'sourceKind', 'source_kind');
      const daysUntilExpiry = readNum(rawPayload, 'daysUntilExpiry', 'days_until_expiry');
      return {
        eventType,
        recordId: envelopeId,
        ids: { envelopeId, sourceId },
        scalars: { sourceKind, daysUntilExpiry },
      };
    }
    case 'sign.envelope.attention_needed': {
      // Strictly drop all untrusted counterparty prose (comments, clause excerpts, author labels, titles, emails).
      const envelopeId = readUuid(rawPayload, 'envelopeId', 'envelope_id');
      const reason = normalizeSignAttentionReason(rawPayload.reason);
      const rawOpenCount = readNum(rawPayload, 'openChangeRequestCount', 'open_change_request_count');
      const openChangeRequestCount =
        rawOpenCount !== null && rawOpenCount >= 0 ? Math.floor(rawOpenCount) : null;
      const rawDaysSince = readNum(rawPayload, 'daysSinceEvent', 'days_since_event');
      const daysSinceEvent =
        rawDaysSince !== null && rawDaysSince >= 0 ? Math.floor(rawDaysSince) : null;
      const bucket = normalizeSignAttentionBucket(rawPayload.bucket);
      return {
        eventType,
        recordId: envelopeId,
        ids: { envelopeId },
        scalars: { reason, openChangeRequestCount, daysSinceEvent, bucket },
      };
    }
    case 'sign.seal_cert.expiring_soon': {
      // Strictly exclude caller-supplied counts, mode, expiryStatus, daysUntilExpiry, serials,
      // subjects, issuers, labels, CSC URLs, credential IDs, hints, or ciphertext.
      // Non-secret expiry status is always hydrated authoritatively via sign.flow.seal_cert_expiring_eval.
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'expired' || rawBucket === 'd7' || rawBucket === 'd14' || rawBucket === 'd30'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: null,
        ids: {},
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'sign.scheduled_send.missed': {
      // Strictly exclude caller-supplied counts, envelope IDs, titles, signer emails, error codes,
      // or free text. Aggregate counts and age buckets are always hydrated authoritatively via
      // sign.flow.scheduled_send_missed_eval.
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'd7_plus' ||
        rawBucket === 'h72_168' ||
        rawBucket === 'h24_72' ||
        rawBucket === 'failed_recent'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: null,
        ids: {},
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'sign.obligation.renewal_due': {
      const obligationId = readUuid(rawPayload, 'obligationId', 'obligation_id');
      const envelopeId = readUuid(rawPayload, 'envelopeId', 'envelope_id');
      const expiryDate = readStr(rawPayload, 'expiryDate', 'expiry_date');
      const bucket = readStr(rawPayload, 'bucket');
      const daysUntilRenewal = readNum(rawPayload, 'daysUntilRenewal', 'days_until_renewal');
      return {
        eventType,
        recordId: obligationId,
        ids: { obligationId, envelopeId },
        scalars: { expiryDate, bucket, daysUntilRenewal },
      };
    }
    case 'sign.installment.due': {
      const installmentId = readUuid(rawPayload, 'installmentId', 'installment_id');
      const envelopeId = readUuid(rawPayload, 'envelopeId', 'envelope_id');
      const seq = readNum(rawPayload, 'seq');
      const amount = readStr(rawPayload, 'amount');
      const currency = readStr(rawPayload, 'currency');
      const dueDate = readStr(rawPayload, 'dueDate', 'due_date');
      const bucket = readStr(rawPayload, 'bucket');
      const daysUntilDue = readNum(rawPayload, 'daysUntilDue', 'days_until_due');
      const overdueDays = readNum(rawPayload, 'overdueDays', 'overdue_days');
      return {
        eventType,
        recordId: installmentId,
        ids: { installmentId, envelopeId },
        scalars: { seq, amount, currency, dueDate, bucket, daysUntilDue, overdueDays },
      };
    }
    case 'finance.payment_collection.received': {
      const eventId = readUuid(rawPayload, 'eventId', 'event_id');
      const intentId = readUuid(rawPayload, 'intentId', 'intent_id');
      const proposalId = readUuid(rawPayload, 'proposalId', 'proposal_id');
      const referenceId = readUuid(rawPayload, 'referenceId', 'reference_id');
      const provider = readStr(rawPayload, 'provider');
      const currency = readStr(rawPayload, 'currency');
      const amount = readStr(rawPayload, 'amount');
      return {
        eventType,
        recordId: eventId ?? intentId,
        ids: { eventId, intentId, proposalId, referenceId },
        scalars: { provider, currency, amount },
      };
    }
    case 'finance.voucher.recorded': {
      const voucherId = readUuid(rawPayload, 'voucherId', 'voucher_id');
      const journalEntryId = readUuid(rawPayload, 'journalEntryId', 'journal_entry_id');
      const type = readStr(rawPayload, 'type');
      return { eventType, recordId: voucherId, ids: { voucherId, journalEntryId }, scalars: { type } };
    }
    case 'finance.bank.imported': {
      // Strictly exclude bankAccount and any raw account identifiers from trigger refs.
      const importId = readUuid(rawPayload, 'importId', 'import_id');
      const ambiguous = readNum(rawPayload, 'ambiguous');
      const conflicts = readNum(rawPayload, 'conflicts');
      return {
        eventType,
        recordId: importId,
        ids: { importId },
        scalars: { ambiguous, conflicts },
      };
    }
    case 'finance.portal_list.recorded': {
      // Strictly exclude tax codes, filenames, credentials, and raw error text.
      const listId = readUuid(rawPayload, 'listId', 'list_id');
      return {
        eventType,
        recordId: listId,
        ids: { listId },
        scalars: {},
      };
    }
    case 'finance.invoice.overdue': {
      const invoiceId = readUuid(rawPayload, 'invoiceId', 'invoice_id');
      const overdueDays = readNum(rawPayload, 'overdueDays', 'overdue_days');
      const amountDue = readStr(rawPayload, 'amountDue', 'amount_due');
      const currency = readStr(rawPayload, 'currency');
      const invoiceSource = readStr(rawPayload, 'invoiceSource', 'invoice_source');
      return {
        eventType,
        recordId: invoiceId,
        ids: { invoiceId },
        scalars: { overdueDays, amountDue, currency, invoiceSource },
      };
    }
    case 'finance.payable.overdue': {
      // Strictly exclude caller-supplied amounts, counts, supplier names, bank account numbers, or tax codes.
      // Aggregate overdue 331 facts are always hydrated authoritatively via finance.flow.overdue_payable_candidates.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket !== null && (PAYABLE_OVERDUE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { bucket },
      };
    }
    case 'finance.advance.overdue': {
      // Strictly exclude caller-supplied amounts, counts, employee names, party UUIDs, or advance dates.
      // Aggregate overdue TK 141 / 1130 facts are always hydrated authoritatively via finance.flow.overdue_advance_candidates.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket !== null && (ADVANCE_OVERDUE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { bucket },
      };
    }
    case 'finance.bank.balance_mismatch': {
      // Strictly exclude caller-supplied balances, differences, counts, bank account numbers, party names, or tax codes.
      // Balance mismatch facts are always hydrated authoritatively via finance.flow.bank_balance_mismatch_candidates.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAccountCode = readStr(rawPayload, 'accountCode', 'bankAccount', 'bank_account');
      const accountCode =
        rawAccountCode !== null && rawAccountCode.trim().length > 0 && rawAccountCode.trim().length <= 64
          ? rawAccountCode.trim()
          : null;
      const rawDate = readStr(rawPayload, 'statementDate', 'asOfDate', 'statement_date');
      const statementDate = rawDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
      const rawBucket = readStr(rawPayload, 'driftBucket', 'drift_bucket');
      const driftBucket =
        rawBucket !== null && (BANK_BALANCE_DRIFT_BUCKET_KEYS as readonly string[]).includes(rawBucket)
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { accountCode, statementDate, driftBucket },
      };
    }
    case 'finance.stock.low': {
      // Strictly exclude caller-supplied item names, SKU codes, quantities, suppliers, or prices.
      // Low-stock facts are always hydrated authoritatively via finance.flow.low_stock_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const itemId = readUuid(rawPayload, 'itemId', 'item_id');
      const rawDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      const asOfDate = rawDate !== null && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket !== null && (STOCK_LOW_BUCKET_KEYS as readonly string[]).includes(rawBucket)
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: itemId ?? legalEntityId,
        ids: { legalEntityId, itemId },
        scalars: { asOfDate, bucket },
      };
    }
    case 'finance.fx.revaluation_due': {
      // Strictly exclude caller-supplied amounts, counts, rates, party names, party UUIDs, document IDs, or invoice details.
      // Aggregate FX revaluation facts are always hydrated authoritatively via finance.flow.fx_revaluation_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawCurrency = readStr(rawPayload, 'currency');
      const normalizedCurrency = rawCurrency !== null ? rawCurrency.trim().toUpperCase() : null;
      const currency =
        normalizedCurrency !== null && /^[A-Z]{3}$/.test(normalizedCurrency)
          ? normalizedCurrency
          : null;
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { currency, period },
      };
    }
    case 'finance.depreciation.due': {
      // Strictly exclude caller-supplied amounts, counts, asset names, asset IDs, supplier PII, or overrides.
      // Aggregate depreciation facts are always hydrated authoritatively via finance.flow.depreciation_due_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawMonth = readStr(rawPayload, 'month');
      const month =
        rawMonth !== null && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth) ? rawMonth : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { month },
      };
    }
    case 'finance.recurring_sales.due': {
      // Strictly exclude caller-supplied amounts, counts, horizon overrides, customer names, invoice IDs, or line descriptions.
      // Aggregate recurring sales facts are always hydrated authoritatively via finance.flow.recurring_sales_due_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      const asOfDate =
        rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)
          ? rawAsOfDate
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'overdue' ||
        rawBucket === 'failed_runs' ||
        rawBucket === 'due_today' ||
        rawBucket === 'upcoming'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, bucket },
      };
    }
    case 'finance.stock_lot.expiring_soon': {
      // Strictly exclude caller-supplied counts, warnDays overrides, supplier names, lot codes, item names, or internal lot/item UUIDs.
      // Aggregate FEFO lot expiry facts are always hydrated authoritatively via finance.flow.stock_lot_expiring_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket = rawBucket === 'expired' || rawBucket === 'expiring' ? rawBucket : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, bucket },
      };
    }
    case 'finance.fct.unassessed_due': {
      // Strictly exclude caller-supplied counts, amounts, supplier names, tax codes, invoice numbers, invoice IDs, or free text.
      // Aggregate FCT period facts are always hydrated authoritatively via finance.flow.fct_unassessed_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'unassessed' ||
        rawBucket === 'draft_assessments' ||
        rawBucket === 'missing_receipt'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.missing_invoices.detected': {
      // Strictly exclude caller-supplied counts, amounts, seller names, tax codes, invoice numbers, invoice IDs, or free text.
      // Aggregate reconciliation facts are always hydrated authoritatively via finance.flow.missing_invoices_candidates_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'missing' || rawBucket === 'amount_mismatch' || rawBucket === 'period_too_large'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.document_request.overdue': {
      // Strictly exclude caller-supplied counts, recipient names, emails, bank line notes, request IDs, or link tokens.
      // Aggregate overdue facts are always hydrated authoritatively via finance.flow.document_request_overdue_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'overdue_d8_plus' ||
        rawBucket === 'overdue_d4_7' ||
        rawBucket === 'overdue_d1_3'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.balance_confirmation.disputed_unhandled': {
      // Strictly exclude caller-supplied counts, party/entity names, tax codes, responder names,
      // dispute notes, claimed amounts, request IDs, or token hashes.
      // Aggregate disputed facts are always hydrated authoritatively via finance.flow.balance_confirmation_disputed_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'triage_failed' ||
        rawBucket === 'disputed_unhandled_d8_plus' ||
        rawBucket === 'triage_pending_stale' ||
        rawBucket === 'disputed_unhandled_d4_7'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.einvoice_notice.pending_followup': {
      // Strictly exclude caller-supplied counts, correct_text, party/buyer names or addresses,
      // tax codes, invoice numbers, draft IDs, notice IDs, mail IDs, or created_by UUIDs.
      // Aggregate pending notice facts are always hydrated authoritatively via finance.flow.einvoice_notice_pending_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'pending_d8_plus' ||
        rawBucket === 'pending_d4_7' ||
        rawBucket === 'pending_d1_3'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.misa_amis_push.attention_needed': {
      // Strictly exclude caller-supplied counts, reason text, org_refid, org_refno,
      // party names, amounts, payload digests, params, or row/source/connection UUIDs.
      // Aggregate push attention facts are always hydrated authoritatively via finance.flow.misa_amis_push_attention_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'ambiguous_over_3d' ||
        rawBucket === 'sent_over_24h' ||
        rawBucket === 'failed_or_refused' ||
        rawBucket === 'stuck_queued_or_sending'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.bank_feed.sync_attention': {
      // Strictly exclude caller-supplied counts, bank_account, external_account_id,
      // account_number, cursor, display_name, status_reason, or connection/row UUIDs.
      // Aggregate bank feed sync facts are always hydrated authoritatively via finance.flow.bank_feed_sync_attention_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'action_required' ||
        rawBucket === 'transient_failure' ||
        rawBucket === 'stale_or_never_synced'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.einvoice_draft.stuck_or_failed': {
      // Strictly exclude caller-supplied counts, buyer tax codes, names, addresses, emails,
      // identities, amounts, error codes/messages, issued numbers, provider refs, or draft/series/file UUIDs.
      // Aggregate draft health facts are always hydrated authoritatively via finance.flow.einvoice_draft_health_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'failed_or_rejected' ||
        rawBucket === 'stuck_submitting_or_pending' ||
        rawBucket === 'issued_missing_files'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.stock_count.draft_overdue': {
      // Strictly exclude caller-supplied counts, notes, amounts, item names, loss norms,
      // or row/warehouse/user/voucher UUIDs.
      // Aggregate overdue draft counts are always hydrated authoritatively via finance.flow.stock_count_draft_overdue_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'overdue_30d' ||
        rawBucket === 'overdue_14d' ||
        rawBucket === 'overdue_7d' ||
        rawBucket === 'prior_month_draft'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.disbursement_batch.attention_needed': {
      // Strictly exclude caller-supplied counts, amounts, vendor names, bank accounts,
      // references, cancel reasons, error messages, or batch/proposal/user UUIDs.
      // Aggregate counts and VND totals are always hydrated authoritatively via finance.flow.disbursement_batch_attention_eval.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawAsOfDate = readStr(rawPayload, 'asOfDate', 'as_of_date');
      let asOfDate: string | null = null;
      if (rawAsOfDate !== null && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(rawAsOfDate)) {
        const [y, m, d] = rawAsOfDate.split('-').map(Number) as [number, number, number];
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (parsed.toISOString().slice(0, 10) === rawAsOfDate) {
          asOfDate = rawAsOfDate;
        }
      }
      const rawPeriod = readStr(rawPayload, 'period');
      const period =
        rawPeriod !== null && /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(rawPeriod)
          ? rawPeriod
          : null;
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'ambiguous' ||
        rawBucket === 'failed' ||
        rawBucket === 'partial' ||
        rawBucket === 'stuck_queued_or_submitting'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { asOfDate, period, bucket },
      };
    }
    case 'finance.expense_budget.threshold_crossed': {
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const month = readStr(rawPayload, 'month', 'periodYm', 'period_ym');
      const regime = readStr(rawPayload, 'regime');
      const currency = readStr(rawPayload, 'currency');
      const category = readStr(rawPayload, 'category');
      const status = readStr(rawPayload, 'status');
      const threshold = readNum(rawPayload, 'threshold');
      const warningPct = readNum(rawPayload, 'warningPct', 'warning_pct');
      const rawPercentUsedStr = readStr(rawPayload, 'percentUsed', 'percent_used');
      const rawPercentUsedNum = readNum(rawPayload, 'percentUsed', 'percent_used');
      const percentUsed =
        rawPercentUsedStr ?? (rawPercentUsedNum !== null ? String(rawPercentUsedNum) : null);
      const budgetAmount = readStr(rawPayload, 'budgetAmount', 'budget_amount');
      const actualAmount = readStr(rawPayload, 'actualAmount', 'actual_amount');
      const remainingAmount = readStr(rawPayload, 'remainingAmount', 'remaining_amount');
      const totalBudget = readStr(rawPayload, 'totalBudget', 'total_budget');
      const totalActual = readStr(rawPayload, 'totalActual', 'total_actual');
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: {
          month,
          regime,
          currency,
          category,
          status,
          threshold,
          warningPct,
          percentUsed,
          budgetAmount,
          actualAmount,
          remainingAmount,
          totalBudget,
          totalActual,
        },
      };
    }
    case 'finance.recurring_expense.due': {
      const templateId = readUuid(rawPayload, 'templateId', 'template_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const month = readStr(rawPayload, 'month', 'periodYm', 'period_ym');
      const voucherDate = readStr(rawPayload, 'voucherDate', 'voucher_date');
      return {
        eventType,
        recordId: templateId,
        ids: { templateId, legalEntityId },
        scalars: { month, voucherDate },
      };
    }
    case 'finance.month_end.approaching': {
      // Strictly exclude caller-supplied counts, raw bank accounts, party names, tax codes, or secrets.
      // Readiness counts and hasData/status are always hydrated authoritatively from the database.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const period = readStr(rawPayload, 'period', 'periodYm', 'period_ym');
      const windowKey = readStr(rawPayload, 'window', 'windowBucket', 'window_bucket');
      const monthEndDate = readStr(rawPayload, 'monthEndDate', 'month_end_date');
      const daysUntilEnd = readNum(rawPayload, 'daysUntilEnd', 'days_until_end');
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { period, window: windowKey, monthEndDate, daysUntilEnd },
      };
    }
    case 'finance.tax_deadline.approaching': {
      // Strictly exclude caller-supplied amounts, readiness counts, tax codes, receipt numbers, or credentials.
      // Readiness facts are always hydrated authoritatively via finance.flow.tax_deadline_candidates.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const obligation = readStr(rawPayload, 'obligation');
      const period = readStr(rawPayload, 'period');
      const dueDate = readStr(rawPayload, 'dueDate', 'due_date');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket !== null && (TAX_DEADLINE_BUCKET_KEYS as readonly string[]).includes(rawBucket)
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: { obligation, period, dueDate, bucket },
      };
    }
    case 'projects.task.created': {
      const taskId = readUuid(rawPayload, 'taskId', 'task_id');
      const projectId = readUuid(rawPayload, 'projectId', 'project_id');
      return { eventType, recordId: taskId, ids: { taskId, projectId }, scalars: {} };
    }
    case 'projects.cycle.completed': {
      const cycleId = readUuid(rawPayload, 'cycleId', 'cycle_id');
      const projectId = readUuid(rawPayload, 'projectId', 'project_id');
      return { eventType, recordId: cycleId, ids: { cycleId, projectId }, scalars: {} };
    }
    case 'projects.budget.threshold_crossed': {
      const projectId = readUuid(rawPayload, 'projectId', 'project_id');
      const costAlertTier = readStr(rawPayload, 'costAlertTier', 'cost_alert_tier');
      const usedPercent = readNum(rawPayload, 'usedPercent', 'used_percent');
      return { eventType, recordId: projectId, ids: { projectId }, scalars: { costAlertTier, usedPercent } };
    }
    case 'meetings.minutes.published': {
      const meetingId = readUuid(rawPayload, 'meetingId', 'meeting_id');
      return { eventType, recordId: meetingId, ids: { meetingId }, scalars: {} };
    }
    case 'hr.leave.approved': {
      const leaveRequestId = readUuid(rawPayload, 'leaveRequestId', 'leave_request_id');
      const employeeId = readUuid(rawPayload, 'employeeId', 'employee_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const daysCount = readNum(rawPayload, 'daysCount', 'days_count');
      return {
        eventType,
        recordId: leaveRequestId,
        ids: { leaveRequestId, employeeId, legalEntityId },
        scalars: { daysCount },
      };
    }
    case 'hr.approval.waiting': {
      const requestId = readUuid(rawPayload, 'requestId', 'request_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const requestKind = readStr(rawPayload, 'requestKind', 'request_kind');
      return {
        eventType,
        recordId: requestId,
        ids: { requestId, legalEntityId },
        scalars: { requestKind },
      };
    }
    case 'hr.payslip.published': {
      const runId = readUuid(rawPayload, 'runId', 'run_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      return { eventType, recordId: runId, ids: { runId, legalEntityId }, scalars: {} };
    }
    case 'hr.probation.ending_soon': {
      const employeeId = readUuid(rawPayload, 'employeeId', 'employee_id');
      const employmentId = readUuid(rawPayload, 'employmentId', 'employment_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const daysLeft = readNum(rawPayload, 'daysLeft', 'days_left');
      const daysLeftBucket = readStr(rawPayload, 'daysLeftBucket', 'days_left_bucket');
      const dueDate = readStr(rawPayload, 'dueDate', 'due_date');
      const latestDecision = readStr(rawPayload, 'latestDecision', 'latest_decision');
      return {
        eventType,
        recordId: employeeId,
        ids: { employeeId, employmentId, legalEntityId },
        scalars: { daysLeft, daysLeftBucket, dueDate, latestDecision },
      };
    }
    case 'hr.contract.expiring_soon': {
      const employeeId = readUuid(rawPayload, 'employeeId', 'employee_id');
      const employmentId = readUuid(rawPayload, 'employmentId', 'employment_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const daysLeft = readNum(rawPayload, 'daysLeft', 'days_left');
      const daysLeftBucket = readStr(rawPayload, 'daysLeftBucket', 'days_left_bucket');
      const dueDate = readStr(rawPayload, 'dueDate', 'due_date');
      const contractType = readStr(rawPayload, 'contractType', 'contract_type');
      const termMonths = readNum(rawPayload, 'termMonths', 'term_months');
      const fixedTermSequence = readNum(rawPayload, 'fixedTermSequence', 'fixed_term_sequence');
      const consecutiveFixedTermCount = readNum(
        rawPayload,
        'consecutiveFixedTermCount',
        'consecutive_fixed_term_count',
      );
      const art20CapReached = readBool(rawPayload, 'art20CapReached', 'art20_cap_reached');
      return {
        eventType,
        recordId: employeeId,
        ids: { employeeId, employmentId, legalEntityId },
        scalars: {
          daysLeft,
          daysLeftBucket,
          dueDate,
          contractType,
          termMonths,
          fixedTermSequence,
          consecutiveFixedTermCount,
          art20CapReached,
        },
      };
    }
    case 'hr.journey.overdue': {
      // Strictly non-PII IDs and closed scalars only (never title, description, employeeId, names, or salary).
      const journeyItemId = readUuid(rawPayload, 'journeyItemId', 'journey_item_id');
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const journeyKind = readStr(rawPayload, 'journeyKind', 'journey_kind');
      const milestone = readStr(rawPayload, 'milestone');
      const ownerRole = readStr(rawPayload, 'ownerRole', 'owner_role');
      const dueOn = readStr(rawPayload, 'dueOn', 'due_on');
      const daysOverdue = readNum(rawPayload, 'daysOverdue', 'days_overdue');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'd1' || rawBucket === 'd7' || rawBucket === 'd14' ? rawBucket : null;
      return {
        eventType,
        recordId: journeyItemId,
        ids: { journeyItemId, legalEntityId },
        scalars: { journeyKind, milestone, ownerRole, dueOn, daysOverdue, bucket },
      };
    }
    case 'hr.overtime.cap_warning': {
      // Strictly non-PII aggregate counts per (legalEntityId, periodMonth, bucket) only.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawPeriodMonth = readStr(rawPayload, 'periodMonth', 'period_month');
      const periodMonth =
        rawPeriodMonth && /^\d{4}-(0[1-9]|1[0-2])$/.test(rawPeriodMonth) ? rawPeriodMonth : null;
      const annualCapHours = readNum(rawPayload, 'annualCapHours', 'annual_cap_hours');
      const nearMonthlyCount = readNum(rawPayload, 'nearMonthlyCount', 'near_monthly_count');
      const overMonthlyCount = readNum(rawPayload, 'overMonthlyCount', 'over_monthly_count');
      const nearAnnualCount = readNum(rawPayload, 'nearAnnualCount', 'near_annual_count');
      const overAnnualCount = readNum(rawPayload, 'overAnnualCount', 'over_annual_count');
      const overDaily12hCount = readNum(rawPayload, 'overDaily12hCount', 'over_daily_12h_count');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket = rawBucket === 'near' || rawBucket === 'over' ? rawBucket : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: {
          periodMonth,
          annualCapHours: annualCapHours === 300 ? 300 : annualCapHours === 200 ? 200 : null,
          nearMonthlyCount,
          overMonthlyCount,
          nearAnnualCount,
          overAnnualCount,
          overDaily12hCount,
          bucket,
        },
      };
    }
    case 'hr.shift.staffing_gap': {
      // Strictly non-PII aggregate counts per (legalEntityId, week, bucket) only.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawDateFrom = readStr(rawPayload, 'dateFrom', 'date_from');
      const rawDateTo = readStr(rawPayload, 'dateTo', 'date_to');
      const readValidIsoDate = (raw: string | null): string | null => {
        if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
        const [y, m, d] = raw.split('-').map(Number);
        const ms = Date.UTC(y!, m! - 1, d!);
        return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === raw ? raw : null;
      };
      const dateFrom = readValidIsoDate(rawDateFrom);
      const dateTo = readValidIsoDate(rawDateTo);
      const criticalCount = readNum(rawPayload, 'criticalCount', 'critical_count');
      const warnCount = readNum(rawPayload, 'warnCount', 'warn_count');
      const totalGaps = readNum(rawPayload, 'totalGaps', 'total_gaps');
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket = rawBucket === 'warn' || rawBucket === 'critical' ? rawBucket : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: {
          dateFrom,
          dateTo,
          criticalCount,
          warnCount,
          totalGaps,
          bucket,
        },
      };
    }
    case 'hr.leave.carryover_expiring': {
      // Strictly non-PII aggregate counts per (legalEntityId, toYear, bucket) only.
      // Strips employee names, employee UUIDs, salaries, and raw individual day balances.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const rawToYear = readNum(rawPayload, 'toYear', 'to_year');
      const toYear =
        rawToYear !== null && Number.isInteger(rawToYear) && rawToYear >= 2000 && rawToYear <= 2101
          ? rawToYear
          : null;
      const expiringSoonCount = readNum(rawPayload, 'expiringSoonCount', 'expiring_soon_count');
      const expiredUnprocessedCount = readNum(
        rawPayload,
        'expiredUnprocessedCount',
        'expired_unprocessed_count',
      );
      const totalAtRiskCount = readNum(rawPayload, 'totalAtRiskCount', 'total_at_risk_count');
      const rawEarliest = readStr(rawPayload, 'earliestExpiryOn', 'earliest_expiry_on');
      const earliestExpiryOn = (() => {
        if (!rawEarliest || !/^\d{4}-\d{2}-\d{2}$/.test(rawEarliest)) return null;
        const [y, m, d] = rawEarliest.split('-').map(Number);
        const ms = Date.UTC(y!, m! - 1, d!);
        return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === rawEarliest
          ? rawEarliest
          : null;
      })();
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'd30' || rawBucket === 'd14' || rawBucket === 'd7' || rawBucket === 'overdue'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: {
          toYear,
          expiringSoonCount,
          expiredUnprocessedCount,
          totalAtRiskCount,
          earliestExpiryOn,
          bucket,
        },
      };
    }
    case 'hr.compliance_doc.expiring_soon': {
      // Strictly non-PII aggregate counts per (legalEntityId, bucket) only.
      // Strips employee names, employee UUIDs, CCCDs, certificate numbers, and file names or IDs.
      const legalEntityId = readUuid(rawPayload, 'legalEntityId', 'legal_entity_id');
      const expiredCertCount = readNum(rawPayload, 'expiredCertCount', 'expired_cert_count');
      const expiringCertCount = readNum(rawPayload, 'expiringCertCount', 'expiring_cert_count');
      const expiredDocCount = readNum(rawPayload, 'expiredDocCount', 'expired_doc_count');
      const expiringDocCount = readNum(rawPayload, 'expiringDocCount', 'expiring_doc_count');
      const missingMandatoryDocCount = readNum(
        rawPayload,
        'missingMandatoryDocCount',
        'missing_mandatory_doc_count',
      );
      const rawBucket = readStr(rawPayload, 'bucket');
      const bucket =
        rawBucket === 'expired' ||
        rawBucket === 'expiring_soon' ||
        rawBucket === 'missing_mandatory'
          ? rawBucket
          : null;
      return {
        eventType,
        recordId: legalEntityId,
        ids: { legalEntityId },
        scalars: {
          expiredCertCount,
          expiringCertCount,
          expiredDocCount,
          expiringDocCount,
          missingMandatoryDocCount,
          bucket,
        },
      };
    }
    case 'kernel.conversation.inbound_recorded': {
      const conversationId = readUuid(rawPayload, 'conversationId', 'conversation_id');
      const messageId = readUuid(rawPayload, 'messageId', 'message_id');
      const partyId = readUuid(rawPayload, 'partyId', 'party_id');
      const provider = readStr(rawPayload, 'provider');
      const kind = readStr(rawPayload, 'kind');
      const isAutoReply = readBool(rawPayload, 'isAutoReply', 'is_auto_reply');
      const fromBot = readBool(rawPayload, 'fromBot', 'from_bot');
      return {
        eventType,
        recordId: conversationId,
        ids: { conversationId, messageId, partyId },
        scalars: { provider, kind, isAutoReply, fromBot },
      };
    }
    case 'kernel.proposal.original_flagged': {
      // Strictly drop raw XML text, filenames, amounts, tax codes, and vendor names.
      // Differs/signature/entity facts are hydrated authoritatively from extraction and proposal rows.
      const proposalId = readUuid(rawPayload, 'proposalId', 'proposal_id');
      const fileId = readUuid(rawPayload, 'fileId', 'file_id');
      const differs = readBool(rawPayload, 'differs');
      const rawSignature = readStr(rawPayload, 'signature');
      const signature =
        rawSignature === 'unverified' || rawSignature === 'none' ? rawSignature : null;
      return {
        eventType,
        recordId: proposalId,
        ids: { proposalId, fileId },
        scalars: { differs, signature },
      };
    }
    case 'social.variant.outperforming': {
      const variantId = readUuid(rawPayload, 'variantId', 'variant_id');
      const postId = readUuid(rawPayload, 'postId', 'post_id');
      const connectionId = readUuid(rawPayload, 'connectionId', 'connection_id');
      const ratio = readNum(rawPayload, 'ratio', 'reach_ratio');
      return { eventType, recordId: variantId, ids: { variantId, postId, connectionId }, scalars: { ratio } };
    }
    case 'schedule.cron': {
      const weekday = readNum(rawPayload, 'weekday');
      const dayOfMonth = readNum(rawPayload, 'dayOfMonth', 'day_of_month');
      const hour = readNum(rawPayload, 'hour');
      return { eventType, recordId: null, ids: {}, scalars: { weekday, dayOfMonth, hour } };
    }
  }
}
