// SPDX-License-Identifier: AGPL-3.0-only
// Frontend metadata catalog and pure helpers for Ludy Flows UI (#13542, Refs #13365). The starter templates come from the server
// (`flows.templatesList`, #13613); the trigger fields here mirror FLOW_TRIGGER_SPECS in packages/kernel.
import {
  FLOW_LIMITS,
  type FlowAllowedAction,
  type FlowConditionLeaf,
  type FlowConditionOp,
  type FlowProposalAction,
  type FlowRisk,
  type FlowRunStatus,
  type FlowStep,
  type FlowStepRunView,
  type FlowTriggerEvent,
  type FlowTriggerType,
  type FlowView,
} from '@ludy/kernel-contract';

export type FlowFieldKind = 'decimal' | 'number' | 'string' | 'boolean';

export interface FlowFieldOption {
  readonly key: string;
  readonly kind: FlowFieldKind;
}

export interface FlowTriggerMeta {
  readonly event: FlowTriggerEvent;
  readonly triggerType: FlowTriggerType;
  readonly module: string;
  readonly confidential: boolean;
  readonly fields: readonly FlowFieldOption[];
}

export interface FlowActionMeta {
  readonly actionType: FlowAllowedAction;
  readonly kind: 'action' | 'ai';
  readonly mode: 'auto' | 'proposal' | 'ai';
  readonly risk: FlowRisk;
  readonly module: string;
  readonly batchEligible: boolean;
  readonly defaultConfig: Readonly<Record<string, unknown>>;
}

export const FLOW_TRIGGER_CATALOG: Readonly<Record<FlowTriggerEvent, FlowTriggerMeta>> = {
  'crm.deal.won': {
    event: 'crm.deal.won',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.currency', kind: 'string' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.ownerUserId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
      { key: 'party.hasTaxCode', kind: 'boolean' },
    ],
  },
  'crm.deal.stage_changed': {
    event: 'crm.deal.stage_changed',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.currency', kind: 'string' },
      { key: 'deal.stageKind', kind: 'string' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.fromStageId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
    ],
  },
  'crm.quote.accepted': {
    event: 'crm.quote.accepted',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'quote.id', kind: 'string' },
      { key: 'quote.total', kind: 'decimal' },
      { key: 'quote.currency', kind: 'string' },
      { key: 'deal.id', kind: 'string' },
      { key: 'salesOrder.id', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'crm.booking.scheduled': {
    event: 'crm.booking.scheduled',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'booking.id', kind: 'string' },
      { key: 'booking.eventTypeId', kind: 'string' },
      { key: 'booking.hostUserId', kind: 'string' },
      { key: 'booking.hasDeal', kind: 'boolean' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'crm.booking.cancelled': {
    event: 'crm.booking.cancelled',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'booking.id', kind: 'string' },
      { key: 'booking.eventTypeId', kind: 'string' },
      { key: 'booking.hostUserId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'sign.envelope.completed': {
    event: 'sign.envelope.completed',
    triggerType: 'event',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
      { key: 'envelope.hasDeal', kind: 'boolean' },
      { key: 'envelope.hasDeposit', kind: 'boolean' },
      { key: 'deal.id', kind: 'string' },
    ],
  },
  'finance.payment_collection.received': {
    event: 'finance.payment_collection.received',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'collection.intentId', kind: 'string' },
      { key: 'collection.amount', kind: 'decimal' },
      { key: 'collection.currency', kind: 'string' },
      { key: 'collection.provider', kind: 'string' },
      { key: 'collection.legalEntityId', kind: 'string' },
      { key: 'collection.hasExistingProposal', kind: 'boolean' },
    ],
  },
  'finance.voucher.recorded': {
    event: 'finance.voucher.recorded',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'voucher.id', kind: 'string' },
      { key: 'voucher.type', kind: 'string' },
      { key: 'voucher.amount', kind: 'decimal' },
      { key: 'voucher.legalEntityId', kind: 'string' },
    ],
  },
  'finance.bank.imported': {
    event: 'finance.bank.imported',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'bankImport.importId', kind: 'string' },
      { key: 'bankImport.legalEntityId', kind: 'string' },
      { key: 'bankImport.totalLines', kind: 'number' },
      { key: 'bankImport.ambiguousCount', kind: 'number' },
      { key: 'bankImport.conflictCount', kind: 'number' },
      { key: 'bankImport.hasConflicts', kind: 'boolean' },
      { key: 'bankImport.needsReview', kind: 'boolean' },
    ],
  },
  'finance.portal_list.recorded': {
    event: 'finance.portal_list.recorded',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'portalList.listId', kind: 'string' },
      { key: 'portalList.legalEntityId', kind: 'string' },
      { key: 'portalList.period', kind: 'string' },
      { key: 'portalList.direction', kind: 'string' },
      { key: 'portalList.status', kind: 'string' },
      { key: 'portalList.rowCount', kind: 'number' },
      { key: 'portalList.skippedCount', kind: 'number' },
      { key: 'portalList.ownSalesCount', kind: 'number' },
      { key: 'portalList.otherBuyerCount', kind: 'number' },
      { key: 'portalList.hasFailed', kind: 'boolean' },
      { key: 'portalList.hasSkipped', kind: 'boolean' },
      { key: 'portalList.hasOwnSales', kind: 'boolean' },
      { key: 'portalList.hasOtherBuyer', kind: 'boolean' },
      { key: 'portalList.needsReview', kind: 'boolean' },
    ],
  },
  'projects.task.created': {
    event: 'projects.task.created',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'task.id', kind: 'string' },
      { key: 'task.projectId', kind: 'string' },
      { key: 'task.priority', kind: 'string' },
      { key: 'task.issueType', kind: 'string' },
      { key: 'task.status', kind: 'string' },
      { key: 'task.assigneeUserId', kind: 'string' },
    ],
  },
  'projects.cycle.completed': {
    event: 'projects.cycle.completed',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'cycle.id', kind: 'string' },
      { key: 'cycle.projectId', kind: 'string' },
      { key: 'cycle.completedCount', kind: 'number' },
      { key: 'cycle.totalCount', kind: 'number' },
    ],
  },
  'projects.budget.threshold_crossed': {
    event: 'projects.budget.threshold_crossed',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'budget.projectId', kind: 'string' },
      { key: 'budget.usedPercent', kind: 'number' },
      { key: 'budget.costAlertTier', kind: 'string' },
      { key: 'budget.currency', kind: 'string' },
    ],
  },
  'meetings.minutes.published': {
    event: 'meetings.minutes.published',
    triggerType: 'event',
    module: 'meetings',
    confidential: true,
    fields: [
      { key: 'meeting.id', kind: 'string' },
      { key: 'meeting.actionItemCount', kind: 'number' },
      { key: 'meeting.hasDeal', kind: 'boolean' },
      { key: 'meeting.hasProject', kind: 'boolean' },
      { key: 'meeting.visibility', kind: 'string' },
    ],
  },
  'hr.leave.approved': {
    event: 'hr.leave.approved',
    triggerType: 'event',
    module: 'hr',
    confidential: false,
    fields: [
      { key: 'leave.id', kind: 'string' },
      { key: 'leave.employeeId', kind: 'string' },
      { key: 'leave.daysCount', kind: 'number' },
      { key: 'leave.kind', kind: 'string' },
      { key: 'leave.departmentId', kind: 'string' },
      { key: 'leave.legalEntityId', kind: 'string' },
    ],
  },
  'hr.approval.waiting': {
    event: 'hr.approval.waiting',
    triggerType: 'event',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'approval.requestKind', kind: 'string' },
      { key: 'approval.legalEntityId', kind: 'string' },
    ],
  },
  'hr.payslip.published': {
    event: 'hr.payslip.published',
    triggerType: 'event',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'payroll.runId', kind: 'string' },
      { key: 'payroll.period', kind: 'string' },
      { key: 'payroll.legalEntityId', kind: 'string' },
    ],
  },
  'hr.probation.ending_soon': {
    event: 'hr.probation.ending_soon',
    triggerType: 'schedule',
    module: 'hr',
    confidential: false,
    fields: [
      { key: 'probation.employeeId', kind: 'string' },
      { key: 'probation.employmentId', kind: 'string' },
      { key: 'probation.legalEntityId', kind: 'string' },
      { key: 'probation.dueDate', kind: 'string' },
      { key: 'probation.daysLeft', kind: 'number' },
      { key: 'probation.daysLeftBucket', kind: 'string' },
      { key: 'probation.latestDecision', kind: 'string' },
    ],
  },
  'hr.contract.expiring_soon': {
    event: 'hr.contract.expiring_soon',
    triggerType: 'schedule',
    module: 'hr',
    confidential: false,
    fields: [
      { key: 'contract.employeeId', kind: 'string' },
      { key: 'contract.employmentId', kind: 'string' },
      { key: 'contract.legalEntityId', kind: 'string' },
      { key: 'contract.contractType', kind: 'string' },
      { key: 'contract.termMonths', kind: 'number' },
      { key: 'contract.dueDate', kind: 'string' },
      { key: 'contract.daysLeft', kind: 'number' },
      { key: 'contract.daysLeftBucket', kind: 'string' },
      { key: 'contract.fixedTermSequence', kind: 'number' },
      { key: 'contract.consecutiveFixedTermCount', kind: 'number' },
      { key: 'contract.art20CapReached', kind: 'boolean' },
    ],
  },
  'hr.journey.overdue': {
    event: 'hr.journey.overdue',
    triggerType: 'schedule',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'journey.journeyItemId', kind: 'string' },
      { key: 'journey.legalEntityId', kind: 'string' },
      { key: 'journey.journeyKind', kind: 'string' },
      { key: 'journey.milestone', kind: 'string' },
      { key: 'journey.ownerRole', kind: 'string' },
      { key: 'journey.daysOverdue', kind: 'number' },
      { key: 'journey.bucket', kind: 'string' },
    ],
  },
  'hr.overtime.cap_warning': {
    event: 'hr.overtime.cap_warning',
    triggerType: 'schedule',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'overtime.legalEntityId', kind: 'string' },
      { key: 'overtime.periodMonth', kind: 'string' },
      { key: 'overtime.annualCapHours', kind: 'number' },
      { key: 'overtime.nearMonthlyCount', kind: 'number' },
      { key: 'overtime.overMonthlyCount', kind: 'number' },
      { key: 'overtime.nearAnnualCount', kind: 'number' },
      { key: 'overtime.overAnnualCount', kind: 'number' },
      { key: 'overtime.overDaily12hCount', kind: 'number' },
      { key: 'overtime.bucket', kind: 'string' },
    ],
  },
  'hr.shift.staffing_gap': {
    event: 'hr.shift.staffing_gap',
    triggerType: 'schedule',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'staffingGap.legalEntityId', kind: 'string' },
      { key: 'staffingGap.dateFrom', kind: 'string' },
      { key: 'staffingGap.dateTo', kind: 'string' },
      { key: 'staffingGap.criticalCount', kind: 'number' },
      { key: 'staffingGap.warnCount', kind: 'number' },
      { key: 'staffingGap.totalGaps', kind: 'number' },
      { key: 'staffingGap.bucket', kind: 'string' },
    ],
  },
  'hr.leave.carryover_expiring': {
    event: 'hr.leave.carryover_expiring',
    triggerType: 'schedule',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'leaveCarryover.legalEntityId', kind: 'string' },
      { key: 'leaveCarryover.toYear', kind: 'number' },
      { key: 'leaveCarryover.expiringSoonCount', kind: 'number' },
      { key: 'leaveCarryover.expiredUnprocessedCount', kind: 'number' },
      { key: 'leaveCarryover.totalAtRiskCount', kind: 'number' },
      { key: 'leaveCarryover.earliestExpiryOn', kind: 'string' },
      { key: 'leaveCarryover.bucket', kind: 'string' },
    ],
  },
  'hr.compliance_doc.expiring_soon': {
    event: 'hr.compliance_doc.expiring_soon',
    triggerType: 'schedule',
    module: 'hr',
    confidential: true,
    fields: [
      { key: 'complianceDoc.legalEntityId', kind: 'string' },
      { key: 'complianceDoc.expiredCertCount', kind: 'number' },
      { key: 'complianceDoc.expiringCertCount', kind: 'number' },
      { key: 'complianceDoc.expiredDocCount', kind: 'number' },
      { key: 'complianceDoc.expiringDocCount', kind: 'number' },
      { key: 'complianceDoc.missingMandatoryDocCount', kind: 'number' },
      { key: 'complianceDoc.bucket', kind: 'string' },
    ],
  },
  'kernel.conversation.inbound_recorded': {
    event: 'kernel.conversation.inbound_recorded',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'conversation.id', kind: 'string' },
      { key: 'conversation.provider', kind: 'string' },
      { key: 'conversation.kind', kind: 'string' },
      { key: 'conversation.isUnassigned', kind: 'boolean' },
      { key: 'conversation.isFirstMessage', kind: 'boolean' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'kernel.proposal.original_flagged': {
    event: 'kernel.proposal.original_flagged',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'original.proposalId', kind: 'string' },
      { key: 'original.fileId', kind: 'string' },
      { key: 'original.legalEntityId', kind: 'string' },
      { key: 'original.differs', kind: 'boolean' },
      { key: 'original.signature', kind: 'string' },
      { key: 'original.needsReview', kind: 'boolean' },
    ],
  },
  'social.variant.outperforming': {
    event: 'social.variant.outperforming',
    triggerType: 'event',
    module: 'social',
    confidential: false,
    fields: [
      { key: 'variant.id', kind: 'string' },
      { key: 'variant.provider', kind: 'string' },
      { key: 'variant.postId', kind: 'string' },
      { key: 'variant.ratio', kind: 'number' },
    ],
  },
  'crm.deal.stale': {
    event: 'crm.deal.stale',
    triggerType: 'schedule',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.staleDays', kind: 'number' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.ownerUserId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'conversation.id', kind: 'string' },
    ],
  },
  'sign.envelope.expiring_soon': {
    event: 'sign.envelope.expiring_soon',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.daysUntilExpiry', kind: 'number' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
    ],
  },
  'sign.envelope.attention_needed': {
    event: 'sign.envelope.attention_needed',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.reason', kind: 'string' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
      { key: 'envelope.openChangeRequestCount', kind: 'number' },
      { key: 'envelope.daysSinceEvent', kind: 'number' },
      { key: 'envelope.bucket', kind: 'string' },
    ],
  },
  'sign.seal_cert.expiring_soon': {
    event: 'sign.seal_cert.expiring_soon',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'sealCert.asOfDate', kind: 'string' },
      { key: 'sealCert.period', kind: 'string' },
      { key: 'sealCert.mode', kind: 'string' },
      { key: 'sealCert.expiryStatus', kind: 'string' },
      { key: 'sealCert.daysUntilExpiry', kind: 'number' },
      { key: 'sealCert.bucket', kind: 'string' },
      { key: 'sealCert.bucketLabel', kind: 'string' },
      { key: 'sealCert.expiredCount', kind: 'number' },
      { key: 'sealCert.expiringSoonCount', kind: 'number' },
      { key: 'sealCert.sevenDayCount', kind: 'number' },
      { key: 'sealCert.fourteenDayCount', kind: 'number' },
      { key: 'sealCert.thirtyDayCount', kind: 'number' },
      { key: 'sealCert.needsReview', kind: 'boolean' },
      { key: 'sealCert.hasData', kind: 'boolean' },
    ],
  },
  'sign.scheduled_send.missed': {
    event: 'sign.scheduled_send.missed',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'scheduledSend.asOfDate', kind: 'string' },
      { key: 'scheduledSend.period', kind: 'string' },
      { key: 'scheduledSend.bucket', kind: 'string' },
      { key: 'scheduledSend.bucketLabel', kind: 'string' },
      { key: 'scheduledSend.totalAffectedCount', kind: 'number' },
      { key: 'scheduledSend.missedCount', kind: 'number' },
      { key: 'scheduledSend.stuckOverdueCount', kind: 'number' },
      { key: 'scheduledSend.missedFailedCount', kind: 'number' },
      { key: 'scheduledSend.failedOtherCount', kind: 'number' },
      { key: 'scheduledSend.oldestAgeHours', kind: 'number' },
      { key: 'scheduledSend.lt24hCount', kind: 'number' },
      { key: 'scheduledSend.h24_72Count', kind: 'number' },
      { key: 'scheduledSend.d3_7Count', kind: 'number' },
      { key: 'scheduledSend.d7PlusCount', kind: 'number' },
      { key: 'scheduledSend.truncated', kind: 'boolean' },
      { key: 'scheduledSend.needsReview', kind: 'boolean' },
      { key: 'scheduledSend.hasData', kind: 'boolean' },
    ],
  },
  'sign.obligation.renewal_due': {
    event: 'sign.obligation.renewal_due',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'obligation.id', kind: 'string' },
      { key: 'obligation.expiryDate', kind: 'string' },
      { key: 'obligation.daysUntilRenewal', kind: 'number' },
      { key: 'obligation.bucket', kind: 'string' },
      { key: 'obligation.autoRenew', kind: 'boolean' },
      { key: 'obligation.renewalNoticeDays', kind: 'number' },
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
      { key: 'envelope.isMultiDocument', kind: 'boolean' },
    ],
  },
  'sign.installment.due': {
    event: 'sign.installment.due',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'installment.id', kind: 'string' },
      { key: 'installment.seq', kind: 'number' },
      { key: 'installment.amount', kind: 'decimal' },
      { key: 'installment.currency', kind: 'string' },
      { key: 'installment.dueDate', kind: 'string' },
      { key: 'installment.daysUntilDue', kind: 'number' },
      { key: 'installment.overdueDays', kind: 'number' },
      { key: 'installment.bucket', kind: 'string' },
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
    ],
  },
  'finance.invoice.overdue': {
    event: 'finance.invoice.overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'invoice.id', kind: 'string' },
      { key: 'invoice.overdueDays', kind: 'number' },
      { key: 'invoice.amountDue', kind: 'decimal' },
      { key: 'invoice.currency', kind: 'string' },
      { key: 'invoice.legalEntityId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.hasZaloConsent', kind: 'boolean' },
    ],
  },
  'finance.payable.overdue': {
    event: 'finance.payable.overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'payableOverdue.legalEntityId', kind: 'string' },
      { key: 'payableOverdue.asOfDate', kind: 'string' },
      { key: 'payableOverdue.bucket', kind: 'string' },
      { key: 'payableOverdue.bucketLabel', kind: 'string' },
      { key: 'payableOverdue.currency', kind: 'string' },
      { key: 'payableOverdue.bucketAmountDue', kind: 'decimal' },
      { key: 'payableOverdue.bucketSupplierCount', kind: 'number' },
      { key: 'payableOverdue.bucketDocumentCount', kind: 'number' },
      { key: 'payableOverdue.maxDaysOverdue', kind: 'number' },
      { key: 'payableOverdue.oldestDueDate', kind: 'string' },
      { key: 'payableOverdue.totalOverdueAmount', kind: 'decimal' },
      { key: 'payableOverdue.totalOverdueSupplierCount', kind: 'number' },
      { key: 'payableOverdue.totalOverdueDocumentCount', kind: 'number' },
      { key: 'payableOverdue.estimatedDueDates', kind: 'boolean' },
      { key: 'payableOverdue.truncated', kind: 'boolean' },
      { key: 'payableOverdue.hasData', kind: 'boolean' },
    ],
  },
  'finance.advance.overdue': {
    event: 'finance.advance.overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'advanceOverdue.legalEntityId', kind: 'string' },
      { key: 'advanceOverdue.asOfDate', kind: 'string' },
      { key: 'advanceOverdue.accountCode', kind: 'string' },
      { key: 'advanceOverdue.bucket', kind: 'string' },
      { key: 'advanceOverdue.bucketLabel', kind: 'string' },
      { key: 'advanceOverdue.currency', kind: 'string' },
      { key: 'advanceOverdue.bucketBalance', kind: 'decimal' },
      { key: 'advanceOverdue.bucketPersonCount', kind: 'number' },
      { key: 'advanceOverdue.maxDaysOpen', kind: 'number' },
      { key: 'advanceOverdue.totalOverdueBalance', kind: 'decimal' },
      { key: 'advanceOverdue.totalOverduePersonCount', kind: 'number' },
      { key: 'advanceOverdue.unnamedBalance', kind: 'decimal' },
      { key: 'advanceOverdue.overSettledCount', kind: 'number' },
      { key: 'advanceOverdue.overSettledTotal', kind: 'decimal' },
      { key: 'advanceOverdue.truncated', kind: 'boolean' },
      { key: 'advanceOverdue.hasData', kind: 'boolean' },
    ],
  },
  'finance.bank.balance_mismatch': {
    event: 'finance.bank.balance_mismatch',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'bankMismatch.legalEntityId', kind: 'string' },
      { key: 'bankMismatch.asOfDate', kind: 'string' },
      { key: 'bankMismatch.accountCode', kind: 'string' },
      { key: 'bankMismatch.statementDate', kind: 'string' },
      { key: 'bankMismatch.driftBucket', kind: 'string' },
      { key: 'bankMismatch.driftBucketLabel', kind: 'string' },
      { key: 'bankMismatch.currency', kind: 'string' },
      { key: 'bankMismatch.statementBalance', kind: 'decimal' },
      { key: 'bankMismatch.ledgerBalance', kind: 'decimal' },
      { key: 'bankMismatch.difference', kind: 'decimal' },
      { key: 'bankMismatch.absDifference', kind: 'decimal' },
      { key: 'bankMismatch.likelyCause', kind: 'string' },
      { key: 'bankMismatch.likelyCauseLabel', kind: 'string' },
      { key: 'bankMismatch.manualVoucherCount', kind: 'number' },
      { key: 'bankMismatch.duplicateLineCount', kind: 'number' },
      { key: 'bankMismatch.balanceBreakCount', kind: 'number' },
      { key: 'bankMismatch.hasData', kind: 'boolean' },
    ],
  },
  'finance.stock.low': {
    event: 'finance.stock.low',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'stockLow.legalEntityId', kind: 'string' },
      { key: 'stockLow.asOfDate', kind: 'string' },
      { key: 'stockLow.itemId', kind: 'string' },
      { key: 'stockLow.itemCode', kind: 'string' },
      { key: 'stockLow.itemName', kind: 'string' },
      { key: 'stockLow.unit', kind: 'string' },
      { key: 'stockLow.bucket', kind: 'string' },
      { key: 'stockLow.bucketLabel', kind: 'string' },
      { key: 'stockLow.leadDays', kind: 'number' },
      { key: 'stockLow.onHand', kind: 'decimal' },
      { key: 'stockLow.dailyOut', kind: 'decimal' },
      { key: 'stockLow.coverDays', kind: 'number' },
      { key: 'stockLow.suggestedQuantity', kind: 'decimal' },
      { key: 'stockLow.hasData', kind: 'boolean' },
    ],
  },
  'finance.fx.revaluation_due': {
    event: 'finance.fx.revaluation_due',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'fxReval.legalEntityId', kind: 'string' },
      { key: 'fxReval.asOfDate', kind: 'string' },
      { key: 'fxReval.reportingDate', kind: 'string' },
      { key: 'fxReval.period', kind: 'string' },
      { key: 'fxReval.regime', kind: 'string' },
      { key: 'fxReval.destination', kind: 'string' },
      { key: 'fxReval.destinationLabel', kind: 'string' },
      { key: 'fxReval.currency', kind: 'string' },
      { key: 'fxReval.bookCurrency', kind: 'string' },
      { key: 'fxReval.itemCount', kind: 'number' },
      { key: 'fxReval.arCount', kind: 'number' },
      { key: 'fxReval.apCount', kind: 'number' },
      { key: 'fxReval.arForeignTotal', kind: 'decimal' },
      { key: 'fxReval.apForeignTotal', kind: 'decimal' },
      { key: 'fxReval.arBookTotal', kind: 'decimal' },
      { key: 'fxReval.apBookTotal', kind: 'decimal' },
      { key: 'fxReval.exposureBookTotal', kind: 'decimal' },
      { key: 'fxReval.hasPendingProposal', kind: 'boolean' },
      { key: 'fxReval.truncated', kind: 'boolean' },
      { key: 'fxReval.hasData', kind: 'boolean' },
    ],
  },
  'finance.depreciation.due': {
    event: 'finance.depreciation.due',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'depreciation.legalEntityId', kind: 'string' },
      { key: 'depreciation.month', kind: 'string' },
      { key: 'depreciation.reportingDate', kind: 'string' },
      { key: 'depreciation.regime', kind: 'string' },
      { key: 'depreciation.currency', kind: 'string' },
      { key: 'depreciation.periodLocked', kind: 'boolean' },
      { key: 'depreciation.canPrepareProposal', kind: 'boolean' },
      { key: 'depreciation.dueCount', kind: 'number' },
      { key: 'depreciation.postedCount', kind: 'number' },
      { key: 'depreciation.fullyAmortizedCount', kind: 'number' },
      { key: 'depreciation.heldBackCount', kind: 'number' },
      { key: 'depreciation.fixedAssetDueCount', kind: 'number' },
      { key: 'depreciation.prepaidDueCount', kind: 'number' },
      { key: 'depreciation.anomalyCount', kind: 'number' },
      { key: 'depreciation.blockingAnomalyCount', kind: 'number' },
      { key: 'depreciation.warningAnomalyCount', kind: 'number' },
      { key: 'depreciation.dueMonthlyCharge', kind: 'decimal' },
      { key: 'depreciation.fixedDueMonthlyCharge', kind: 'decimal' },
      { key: 'depreciation.prepaidDueMonthlyCharge', kind: 'decimal' },
      { key: 'depreciation.postedThisMonthTotal', kind: 'decimal' },
      { key: 'depreciation.closingNbv', kind: 'decimal' },
      { key: 'depreciation.hasAnomalies', kind: 'boolean' },
      { key: 'depreciation.needsReview', kind: 'boolean' },
      { key: 'depreciation.truncated', kind: 'boolean' },
      { key: 'depreciation.hasData', kind: 'boolean' },
    ],
  },
  'finance.recurring_sales.due': {
    event: 'finance.recurring_sales.due',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'recurringSales.legalEntityId', kind: 'string' },
      { key: 'recurringSales.asOfDate', kind: 'string' },
      { key: 'recurringSales.period', kind: 'string' },
      { key: 'recurringSales.horizonDays', kind: 'number' },
      { key: 'recurringSales.currency', kind: 'string' },
      { key: 'recurringSales.bucket', kind: 'string' },
      { key: 'recurringSales.bucketLabel', kind: 'string' },
      { key: 'recurringSales.activeScheduleCount', kind: 'number' },
      { key: 'recurringSales.pausedScheduleCount', kind: 'number' },
      { key: 'recurringSales.endedScheduleCount', kind: 'number' },
      { key: 'recurringSales.dueTodayCount', kind: 'number' },
      { key: 'recurringSales.dueWithinHorizonCount', kind: 'number' },
      { key: 'recurringSales.dueWithinHorizonTotal', kind: 'decimal' },
      { key: 'recurringSales.unissuedCount', kind: 'number' },
      { key: 'recurringSales.unissuedTotal', kind: 'decimal' },
      { key: 'recurringSales.overdueCount', kind: 'number' },
      { key: 'recurringSales.failedRunCount', kind: 'number' },
      { key: 'recurringSales.needsReview', kind: 'boolean' },
      { key: 'recurringSales.truncated', kind: 'boolean' },
      { key: 'recurringSales.hasData', kind: 'boolean' },
    ],
  },
  'finance.stock_lot.expiring_soon': {
    event: 'finance.stock_lot.expiring_soon',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'stockLot.legalEntityId', kind: 'string' },
      { key: 'stockLot.asOfDate', kind: 'string' },
      { key: 'stockLot.period', kind: 'string' },
      { key: 'stockLot.warnDays', kind: 'number' },
      { key: 'stockLot.bucket', kind: 'string' },
      { key: 'stockLot.bucketLabel', kind: 'string' },
      { key: 'stockLot.expiredCount', kind: 'number' },
      { key: 'stockLot.expiringCount', kind: 'number' },
      { key: 'stockLot.totalFlaggedCount', kind: 'number' },
      { key: 'stockLot.needsReview', kind: 'boolean' },
      { key: 'stockLot.hasData', kind: 'boolean' },
    ],
  },
  'finance.fct.unassessed_due': {
    event: 'finance.fct.unassessed_due',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'fct.legalEntityId', kind: 'string' },
      { key: 'fct.asOfDate', kind: 'string' },
      { key: 'fct.period', kind: 'string' },
      { key: 'fct.currency', kind: 'string' },
      { key: 'fct.liabilityAccount', kind: 'string' },
      { key: 'fct.bucket', kind: 'string' },
      { key: 'fct.bucketLabel', kind: 'string' },
      { key: 'fct.unassessedCount', kind: 'number' },
      { key: 'fct.unassessedTotalVnd', kind: 'decimal' },
      { key: 'fct.draftCount', kind: 'number' },
      { key: 'fct.postedCount', kind: 'number' },
      { key: 'fct.voidedCount', kind: 'number' },
      { key: 'fct.assessmentCount', kind: 'number' },
      { key: 'fct.assessedBaseVnd', kind: 'decimal' },
      { key: 'fct.citAmountVnd', kind: 'decimal' },
      { key: 'fct.vatAmountVnd', kind: 'decimal' },
      { key: 'fct.totalTaxVnd', kind: 'decimal' },
      { key: 'fct.filingLifecycle', kind: 'string' },
      { key: 'fct.hasReceipt', kind: 'boolean' },
      { key: 'fct.needsReview', kind: 'boolean' },
      { key: 'fct.truncated', kind: 'boolean' },
      { key: 'fct.hasData', kind: 'boolean' },
    ],
  },
  'finance.missing_invoices.detected': {
    event: 'finance.missing_invoices.detected',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'missingInvoices.legalEntityId', kind: 'string' },
      { key: 'missingInvoices.asOfDate', kind: 'string' },
      { key: 'missingInvoices.period', kind: 'string' },
      { key: 'missingInvoices.currency', kind: 'string' },
      { key: 'missingInvoices.bucket', kind: 'string' },
      { key: 'missingInvoices.bucketLabel', kind: 'string' },
      { key: 'missingInvoices.missingCount', kind: 'number' },
      { key: 'missingInvoices.missingTotalVnd', kind: 'decimal' },
      { key: 'missingInvoices.missingForeignCount', kind: 'number' },
      { key: 'missingInvoices.missingUnvaluedCount', kind: 'number' },
      { key: 'missingInvoices.amountMismatchCount', kind: 'number' },
      { key: 'missingInvoices.amountMismatchTotalVnd', kind: 'decimal' },
      { key: 'missingInvoices.amountMismatchForeignCount', kind: 'number' },
      { key: 'missingInvoices.inInboxCount', kind: 'number' },
      { key: 'missingInvoices.voidInLudyCount', kind: 'number' },
      { key: 'missingInvoices.portalInvoiceCount', kind: 'number' },
      { key: 'missingInvoices.matchedCount', kind: 'number' },
      { key: 'missingInvoices.totalFlaggedCount', kind: 'number' },
      { key: 'missingInvoices.hasSkippedRows', kind: 'boolean' },
      { key: 'missingInvoices.needsReview', kind: 'boolean' },
      { key: 'missingInvoices.truncated', kind: 'boolean' },
      { key: 'missingInvoices.hasData', kind: 'boolean' },
    ],
  },
  'finance.document_request.overdue': {
    event: 'finance.document_request.overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'documentRequest.legalEntityId', kind: 'string' },
      { key: 'documentRequest.asOfDate', kind: 'string' },
      { key: 'documentRequest.period', kind: 'string' },
      { key: 'documentRequest.bucket', kind: 'string' },
      { key: 'documentRequest.bucketLabel', kind: 'string' },
      { key: 'documentRequest.bucketRequestCount', kind: 'number' },
      { key: 'documentRequest.overdueRequestCount', kind: 'number' },
      { key: 'documentRequest.bucketD1to3Count', kind: 'number' },
      { key: 'documentRequest.bucketD4to7Count', kind: 'number' },
      { key: 'documentRequest.bucketD8PlusCount', kind: 'number' },
      { key: 'documentRequest.openItemCount', kind: 'number' },
      { key: 'documentRequest.pendingItemCount', kind: 'number' },
      { key: 'documentRequest.receivedItemCount', kind: 'number' },
      { key: 'documentRequest.receivedPendingReviewCount', kind: 'number' },
      { key: 'documentRequest.reminderDueCount', kind: 'number' },
      { key: 'documentRequest.hasActiveLinkCount', kind: 'number' },
      { key: 'documentRequest.channelEmailCount', kind: 'number' },
      { key: 'documentRequest.channelLinkCount', kind: 'number' },
      { key: 'documentRequest.channelZaloCopyCount', kind: 'number' },
      { key: 'documentRequest.maxDaysOverdue', kind: 'number' },
      { key: 'documentRequest.oldestDueDate', kind: 'string' },
      { key: 'documentRequest.needsReview', kind: 'boolean' },
      { key: 'documentRequest.hasData', kind: 'boolean' },
    ],
  },
  'finance.balance_confirmation.disputed_unhandled': {
    event: 'finance.balance_confirmation.disputed_unhandled',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'balanceConfirmation.legalEntityId', kind: 'string' },
      { key: 'balanceConfirmation.asOfDate', kind: 'string' },
      { key: 'balanceConfirmation.period', kind: 'string' },
      { key: 'balanceConfirmation.bucket', kind: 'string' },
      { key: 'balanceConfirmation.bucketLabel', kind: 'string' },
      { key: 'balanceConfirmation.bucketRequestCount', kind: 'number' },
      { key: 'balanceConfirmation.disputedTotalCount', kind: 'number' },
      { key: 'balanceConfirmation.triageFailedCount', kind: 'number' },
      { key: 'balanceConfirmation.triagePendingStaleCount', kind: 'number' },
      { key: 'balanceConfirmation.disputedD4to7Count', kind: 'number' },
      { key: 'balanceConfirmation.disputedD8PlusCount', kind: 'number' },
      { key: 'balanceConfirmation.triageCompletedCount', kind: 'number' },
      { key: 'balanceConfirmation.direction131Count', kind: 'number' },
      { key: 'balanceConfirmation.direction331Count', kind: 'number' },
      { key: 'balanceConfirmation.maxDaysDisputed', kind: 'number' },
      { key: 'balanceConfirmation.oldestRespondedDate', kind: 'string' },
      { key: 'balanceConfirmation.needsReview', kind: 'boolean' },
      { key: 'balanceConfirmation.hasData', kind: 'boolean' },
    ],
  },
  'finance.einvoice_notice.pending_followup': {
    event: 'finance.einvoice_notice.pending_followup',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'einvoiceNotice.legalEntityId', kind: 'string' },
      { key: 'einvoiceNotice.asOfDate', kind: 'string' },
      { key: 'einvoiceNotice.period', kind: 'string' },
      { key: 'einvoiceNotice.bucket', kind: 'string' },
      { key: 'einvoiceNotice.bucketLabel', kind: 'string' },
      { key: 'einvoiceNotice.bucketNoticeCount', kind: 'number' },
      { key: 'einvoiceNotice.pendingTotalCount', kind: 'number' },
      { key: 'einvoiceNotice.buyerNoticeTodoCount', kind: 'number' },
      { key: 'einvoiceNotice.buyerNoticeMailLinkedCount', kind: 'number' },
      { key: 'einvoiceNotice.formTodoCount', kind: 'number' },
      { key: 'einvoiceNotice.bothTodoCount', kind: 'number' },
      { key: 'einvoiceNotice.fieldBuyerNameCount', kind: 'number' },
      { key: 'einvoiceNotice.fieldBuyerAddressCount', kind: 'number' },
      { key: 'einvoiceNotice.fieldAmountInWordsCount', kind: 'number' },
      { key: 'einvoiceNotice.bucketD1to3Count', kind: 'number' },
      { key: 'einvoiceNotice.bucketD4to7Count', kind: 'number' },
      { key: 'einvoiceNotice.bucketD8PlusCount', kind: 'number' },
      { key: 'einvoiceNotice.maxDaysPending', kind: 'number' },
      { key: 'einvoiceNotice.oldestCreatedDate', kind: 'string' },
      { key: 'einvoiceNotice.needsReview', kind: 'boolean' },
      { key: 'einvoiceNotice.hasData', kind: 'boolean' },
    ],
  },
  'finance.misa_amis_push.attention_needed': {
    event: 'finance.misa_amis_push.attention_needed',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'misaAmisPush.legalEntityId', kind: 'string' },
      { key: 'misaAmisPush.asOfDate', kind: 'string' },
      { key: 'misaAmisPush.period', kind: 'string' },
      { key: 'misaAmisPush.bucket', kind: 'string' },
      { key: 'misaAmisPush.bucketLabel', kind: 'string' },
      { key: 'misaAmisPush.bucketPushCount', kind: 'number' },
      { key: 'misaAmisPush.attentionTotalCount', kind: 'number' },
      { key: 'misaAmisPush.ambiguousOver3dCount', kind: 'number' },
      { key: 'misaAmisPush.sentOver24hCount', kind: 'number' },
      { key: 'misaAmisPush.failedOrRefusedCount', kind: 'number' },
      { key: 'misaAmisPush.failedCount', kind: 'number' },
      { key: 'misaAmisPush.refusedCount', kind: 'number' },
      { key: 'misaAmisPush.stuckQueuedOrSendingCount', kind: 'number' },
      { key: 'misaAmisPush.stuckQueuedCount', kind: 'number' },
      { key: 'misaAmisPush.stuckSendingCount', kind: 'number' },
      { key: 'misaAmisPush.cashVoucherCount', kind: 'number' },
      { key: 'misaAmisPush.purchaseDocumentCount', kind: 'number' },
      { key: 'misaAmisPush.salesDocumentCount', kind: 'number' },
      { key: 'misaAmisPush.maxDaysPending', kind: 'number' },
      { key: 'misaAmisPush.oldestPendingDate', kind: 'string' },
      { key: 'misaAmisPush.needsReview', kind: 'boolean' },
      { key: 'misaAmisPush.hasData', kind: 'boolean' },
    ],
  },
  'finance.bank_feed.sync_attention': {
    event: 'finance.bank_feed.sync_attention',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'bankFeed.legalEntityId', kind: 'string' },
      { key: 'bankFeed.asOfDate', kind: 'string' },
      { key: 'bankFeed.period', kind: 'string' },
      { key: 'bankFeed.bucket', kind: 'string' },
      { key: 'bankFeed.bucketLabel', kind: 'string' },
      { key: 'bankFeed.bucketAccountCount', kind: 'number' },
      { key: 'bankFeed.attentionTotalCount', kind: 'number' },
      { key: 'bankFeed.actionRequiredCount', kind: 'number' },
      { key: 'bankFeed.connectionInactiveCount', kind: 'number' },
      { key: 'bankFeed.credentialsCount', kind: 'number' },
      { key: 'bankFeed.clockCount', kind: 'number' },
      { key: 'bankFeed.configCount', kind: 'number' },
      { key: 'bankFeed.badPageCount', kind: 'number' },
      { key: 'bankFeed.tooManyLinesCount', kind: 'number' },
      { key: 'bankFeed.transientFailureCount', kind: 'number' },
      { key: 'bankFeed.rateLimitedCount', kind: 'number' },
      { key: 'bankFeed.upstreamCount', kind: 'number' },
      { key: 'bankFeed.staleOrNeverSyncedCount', kind: 'number' },
      { key: 'bankFeed.staleSyncedCount', kind: 'number' },
      { key: 'bankFeed.neverSyncedCount', kind: 'number' },
      { key: 'bankFeed.maxDaysStale', kind: 'number' },
      { key: 'bankFeed.oldestPendingDate', kind: 'string' },
      { key: 'bankFeed.needsReview', kind: 'boolean' },
      { key: 'bankFeed.hasData', kind: 'boolean' },
    ],
  },
  'finance.einvoice_draft.stuck_or_failed': {
    event: 'finance.einvoice_draft.stuck_or_failed',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'einvoiceDraft.legalEntityId', kind: 'string' },
      { key: 'einvoiceDraft.asOfDate', kind: 'string' },
      { key: 'einvoiceDraft.period', kind: 'string' },
      { key: 'einvoiceDraft.bucket', kind: 'string' },
      { key: 'einvoiceDraft.bucketLabel', kind: 'string' },
      { key: 'einvoiceDraft.bucketDraftCount', kind: 'number' },
      { key: 'einvoiceDraft.attentionTotalCount', kind: 'number' },
      { key: 'einvoiceDraft.failedOrRejectedCount', kind: 'number' },
      { key: 'einvoiceDraft.failedCount', kind: 'number' },
      { key: 'einvoiceDraft.rejectedCount', kind: 'number' },
      { key: 'einvoiceDraft.releasedWithErrorCount', kind: 'number' },
      { key: 'einvoiceDraft.stuckSubmittingOrPendingCount', kind: 'number' },
      { key: 'einvoiceDraft.stuckSubmittingCount', kind: 'number' },
      { key: 'einvoiceDraft.stuckPendingCount', kind: 'number' },
      { key: 'einvoiceDraft.issuedMissingFilesCount', kind: 'number' },
      { key: 'einvoiceDraft.missingXmlCount', kind: 'number' },
      { key: 'einvoiceDraft.missingPdfCount', kind: 'number' },
      { key: 'einvoiceDraft.maxDaysPending', kind: 'number' },
      { key: 'einvoiceDraft.oldestPendingDate', kind: 'string' },
      { key: 'einvoiceDraft.needsReview', kind: 'boolean' },
      { key: 'einvoiceDraft.hasData', kind: 'boolean' },
    ],
  },
  'finance.stock_count.draft_overdue': {
    event: 'finance.stock_count.draft_overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'stockCount.legalEntityId', kind: 'string' },
      { key: 'stockCount.asOfDate', kind: 'string' },
      { key: 'stockCount.period', kind: 'string' },
      { key: 'stockCount.bucket', kind: 'string' },
      { key: 'stockCount.bucketLabel', kind: 'string' },
      { key: 'stockCount.bucketDraftCount', kind: 'number' },
      { key: 'stockCount.attentionTotalCount', kind: 'number' },
      { key: 'stockCount.overdue30dCount', kind: 'number' },
      { key: 'stockCount.overdue14dCount', kind: 'number' },
      { key: 'stockCount.overdue7dCount', kind: 'number' },
      { key: 'stockCount.priorMonthDraftCount', kind: 'number' },
      { key: 'stockCount.priorMonthTotalCount', kind: 'number' },
      { key: 'stockCount.closedMonthDraftCount', kind: 'number' },
      { key: 'stockCount.maxDaysOld', kind: 'number' },
      { key: 'stockCount.oldestCountDate', kind: 'string' },
      { key: 'stockCount.needsReview', kind: 'boolean' },
      { key: 'stockCount.hasData', kind: 'boolean' },
    ],
  },
  'finance.disbursement_batch.attention_needed': {
    event: 'finance.disbursement_batch.attention_needed',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'disbursementBatch.legalEntityId', kind: 'string' },
      { key: 'disbursementBatch.asOfDate', kind: 'string' },
      { key: 'disbursementBatch.period', kind: 'string' },
      { key: 'disbursementBatch.bucket', kind: 'string' },
      { key: 'disbursementBatch.bucketLabel', kind: 'string' },
      { key: 'disbursementBatch.bucketBatchCount', kind: 'number' },
      { key: 'disbursementBatch.bucketTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.attentionTotalCount', kind: 'number' },
      { key: 'disbursementBatch.attentionTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.ambiguousCount', kind: 'number' },
      { key: 'disbursementBatch.ambiguousTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.failedCount', kind: 'number' },
      { key: 'disbursementBatch.failedTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.partialCount', kind: 'number' },
      { key: 'disbursementBatch.partialTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.stuckQueuedCount', kind: 'number' },
      { key: 'disbursementBatch.stuckSubmittingCount', kind: 'number' },
      { key: 'disbursementBatch.stuckTotalCount', kind: 'number' },
      { key: 'disbursementBatch.stuckTotalVnd', kind: 'decimal' },
      { key: 'disbursementBatch.maxHoursWaiting', kind: 'number' },
      { key: 'disbursementBatch.oldestBatchDate', kind: 'string' },
      { key: 'disbursementBatch.needsReview', kind: 'boolean' },
      { key: 'disbursementBatch.hasData', kind: 'boolean' },
    ],
  },
  'finance.expense_budget.threshold_crossed': {
    event: 'finance.expense_budget.threshold_crossed',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'budget.legalEntityId', kind: 'string' },
      { key: 'budget.month', kind: 'string' },
      { key: 'budget.regime', kind: 'string' },
      { key: 'budget.currency', kind: 'string' },
      { key: 'budget.category', kind: 'string' },
      { key: 'budget.status', kind: 'string' },
      { key: 'budget.threshold', kind: 'number' },
      { key: 'budget.warningPct', kind: 'number' },
      { key: 'budget.percentUsed', kind: 'number' },
      { key: 'budget.budgetAmount', kind: 'decimal' },
      { key: 'budget.actualAmount', kind: 'decimal' },
      { key: 'budget.remainingAmount', kind: 'decimal' },
      { key: 'budget.totalBudget', kind: 'decimal' },
      { key: 'budget.totalActual', kind: 'decimal' },
    ],
  },
  'finance.recurring_expense.due': {
    event: 'finance.recurring_expense.due',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'recurring.templateId', kind: 'string' },
      { key: 'recurring.legalEntityId', kind: 'string' },
      { key: 'recurring.month', kind: 'string' },
      { key: 'recurring.category', kind: 'string' },
      { key: 'recurring.voucherType', kind: 'string' },
      { key: 'recurring.voucherDate', kind: 'string' },
      { key: 'recurring.dayOfMonth', kind: 'number' },
      { key: 'recurring.amount', kind: 'decimal' },
      { key: 'recurring.currency', kind: 'string' },
      { key: 'recurring.expenseAccount', kind: 'string' },
      { key: 'recurring.cashAccount', kind: 'string' },
      { key: 'recurring.hasParty', kind: 'boolean' },
      { key: 'recurring.partyId', kind: 'string' },
      { key: 'recurring.description', kind: 'string' },
    ],
  },
  'finance.month_end.approaching': {
    event: 'finance.month_end.approaching',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'monthEnd.legalEntityId', kind: 'string' },
      { key: 'monthEnd.period', kind: 'string' },
      { key: 'monthEnd.window', kind: 'string' },
      { key: 'monthEnd.daysUntilEnd', kind: 'number' },
      { key: 'monthEnd.monthEndDate', kind: 'string' },
      { key: 'monthEnd.hasData', kind: 'boolean' },
      { key: 'monthEnd.status', kind: 'string' },
      { key: 'monthEnd.statusLabel', kind: 'string' },
      { key: 'monthEnd.windowLabel', kind: 'string' },
      { key: 'monthEnd.pendingProposals', kind: 'number' },
      { key: 'monthEnd.unbookedBankLines', kind: 'number' },
      { key: 'monthEnd.portalListsCount', kind: 'number' },
      { key: 'monthEnd.stockCloseOpen', kind: 'boolean' },
      { key: 'monthEnd.stockCloseLabel', kind: 'string' },
      { key: 'monthEnd.openItemsCount', kind: 'number' },
      { key: 'monthEnd.isFirstWindowForPeriod', kind: 'boolean' },
    ],
  },
  'finance.tax_deadline.approaching': {
    event: 'finance.tax_deadline.approaching',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'taxDeadline.legalEntityId', kind: 'string' },
      { key: 'taxDeadline.obligation', kind: 'string' },
      { key: 'taxDeadline.obligationLabel', kind: 'string' },
      { key: 'taxDeadline.period', kind: 'string' },
      { key: 'taxDeadline.dueDate', kind: 'string' },
      { key: 'taxDeadline.daysLeft', kind: 'number' },
      { key: 'taxDeadline.bucket', kind: 'string' },
      { key: 'taxDeadline.bucketLabel', kind: 'string' },
      { key: 'taxDeadline.overdue', kind: 'boolean' },
      { key: 'taxDeadline.readiness', kind: 'string' },
      { key: 'taxDeadline.readinessLabel', kind: 'string' },
      { key: 'taxDeadline.blockerCount', kind: 'number' },
      { key: 'taxDeadline.attentionCount', kind: 'number' },
      { key: 'taxDeadline.hasData', kind: 'boolean' },
      { key: 'taxDeadline.overdueCount', kind: 'number' },
      { key: 'taxDeadline.dueSoon7dCount', kind: 'number' },
      { key: 'taxDeadline.blockedCount', kind: 'number' },
      { key: 'taxDeadline.fctOpenCount', kind: 'number' },
    ],
  },
  'schedule.cron': {
    event: 'schedule.cron',
    triggerType: 'schedule',
    module: 'kernel',
    confidential: false,
    fields: [
      { key: 'schedule.weekday', kind: 'number' },
      { key: 'schedule.dayOfMonth', kind: 'number' },
      { key: 'schedule.hour', kind: 'number' },
    ],
  },
};

export const FLOW_ACTION_CATALOG: Readonly<Record<FlowAllowedAction, FlowActionMeta>> = {
  // R0/R1 Auto-run internal actions
  'kernel.flow.create_task': {
    actionType: 'kernel.flow.create_task',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { title: '' },
  },
  'projects.flow.create_task': {
    actionType: 'projects.flow.create_task',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'projects',
    batchEligible: false,
    defaultConfig: { projectId: '', title: '' },
  },
  'projects.flow.create_project_from_template': {
    actionType: 'projects.flow.create_project_from_template',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'projects',
    batchEligible: false,
    defaultConfig: { builtinKey: 'client-onboarding', name: '' },
  },
  'crm.flow.move_deal': {
    actionType: 'crm.flow.move_deal',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { dealId: '{{trigger.deal.id}}', stageId: '' },
  },
  'kernel.flow.assign_conversation': {
    actionType: 'kernel.flow.assign_conversation',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: '' },
  },
  'kernel.flow.add_conversation_note': {
    actionType: 'kernel.flow.add_conversation_note',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { conversationId: '{{trigger.conversation.id}}', body: '' },
  },
  'kernel.calendar.leave_block_add': {
    actionType: 'kernel.calendar.leave_block_add',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { title: 'OOO', allDay: true },
  },
  'messenger.message.system_post': {
    actionType: 'messenger.message.system_post',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'messenger',
    batchEligible: false,
    defaultConfig: { channelId: '', body: '' },
  },
  'kernel.notification.dispatch': {
    actionType: 'kernel.notification.dispatch',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { kind: 'kernel.flow_notice' },
  },

  // R2/R3 Human-approval proposals (NEVER auto-executed; split by SINGLE_APPROVAL_COMMANDS)
  'finance.voucher.record': {
    actionType: 'finance.voucher.record',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.einvoice_draft.create_approved': {
    actionType: 'finance.einvoice_draft.create_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.payment_reminder.send_approved': {
    actionType: 'finance.payment_reminder.send_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.einvoice.issue': {
    actionType: 'finance.einvoice.issue',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'finance',
    batchEligible: false,
    defaultConfig: { payload: { draftId: '' } },
  },
  'kernel.conversation.reply_approved': {
    actionType: 'kernel.conversation.reply_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { conversationId: '{{trigger.conversation.id}}', body: '' } },
  },
  'crm.quote.send_approved': {
    actionType: 'crm.quote.send_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { quoteId: '', via: 'link' } },
  },
  'crm.booking.zns_remind_approved': {
    actionType: 'crm.booking.zns_remind_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { bookingId: '{{trigger.booking.id}}' } },
  },
  'crm.order.zns_notify_approved': {
    actionType: 'crm.order.zns_notify_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { orderId: '{{trigger.salesOrder.id}}', noticeType: 'order_confirmed' } },
  },
  'ads.campaign.launch': {
    actionType: 'ads.campaign.launch',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'ads',
    batchEligible: false,
    defaultConfig: { payload: { draftId: '' } },
  },
  'email.campaign.schedule_approved': {
    actionType: 'email.campaign.schedule_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'email',
    batchEligible: false,
    defaultConfig: { payload: { campaignId: '' } },
  },
  'sign.envelope_draft.create_approved': {
    actionType: 'sign.envelope_draft.create_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'sign',
    batchEligible: false,
    defaultConfig: { payload: {} },
  },

  // Metered zero-tool AI steps
  'ai.classify': {
    actionType: 'ai.classify',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { allowedLabels: ['sales', 'support', 'billing'] },
  },
  'ai.extract': {
    actionType: 'ai.extract',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { fields: ['summary', 'deadline'] },
  },
  'ai.summarize': {
    actionType: 'ai.summarize',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { language: 'vi' },
  },
  'ai.draft': {
    actionType: 'ai.draft',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { language: 'vi' },
  },
};

// Proposal actions backed by merged Slice 1b FLOW_PROPOSAL_PREPARERS & approval policies that can be fully configured in the linear builder.
// Note: crm.quote.send_approved requires a draft quote and is excluded until a draft-quote trigger lands (Slice 2).
export const BUILDER_EXECUTABLE_PROPOSAL_ACTIONS: readonly FlowProposalAction[] = [
  'kernel.conversation.reply_approved',
  'crm.booking.zns_remind_approved',
  'crm.order.zns_notify_approved',
  'email.campaign.schedule_approved',
  'sign.envelope_draft.create_approved',
] as const;

// Triggers that implement live sample loading in kernel.flow.dry_run (loadDryRunSamples in packages/kernel/src/automation-flows.ts).
export const DRY_RUN_SUPPORTED_TRIGGERS: ReadonlySet<string> = new Set([
  'crm.deal.won',
  'crm.deal.stage_changed',
  'crm.deal.stale',
  'crm.quote.accepted',
  'crm.booking.scheduled',
  'hr.leave.approved',
  'hr.probation.ending_soon',
  'hr.contract.expiring_soon',
  'hr.journey.overdue',
  'hr.overtime.cap_warning',
  'hr.shift.staffing_gap',
  'hr.leave.carryover_expiring',
  'hr.compliance_doc.expiring_soon',
  'finance.payment_collection.received',
  'finance.voucher.recorded',
  'finance.bank.imported',
  'finance.portal_list.recorded',
  'kernel.proposal.original_flagged',
  'finance.month_end.approaching',
  'finance.tax_deadline.approaching',
  'projects.task.created',
  'kernel.conversation.inbound_recorded',
  'sign.obligation.renewal_due',
  'sign.installment.due',
  'sign.envelope.attention_needed',
]);

export type FlowDisplayStatus = 'enabled' | 'paused' | 'error' | 'draft' | 'archived';

export function deriveFlowDisplayStatus(
  flow: Pick<FlowView, 'status' | 'pausedReason' | 'consecutiveFails'>,
): FlowDisplayStatus {
  if (flow.status === 'archived') return 'archived';
  if (flow.status === 'enabled') {
    return flow.consecutiveFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS ? 'error' : 'enabled';
  }
  if (flow.status === 'paused') {
    if (
      flow.pausedReason === 'consecutive_failures' ||
      flow.pausedReason === 'actor_permission_lost' ||
      flow.consecutiveFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS
    ) {
      return 'error';
    }
    return 'paused';
  }
  return 'draft';
}

export const FLOW_DISPLAY_STATUS_VARIANT: Readonly<
  Record<FlowDisplayStatus, 'success' | 'warning' | 'destructive' | 'secondary'>
> = {
  enabled: 'success',
  paused: 'warning',
  error: 'destructive',
  draft: 'secondary',
  archived: 'secondary',
};

export const FLOW_RUN_STATUS_VARIANT: Readonly<
  Record<FlowRunStatus, 'success' | 'proposal' | 'warning' | 'destructive' | 'secondary' | 'brand'>
> = {
  queued: 'secondary',
  running: 'brand',
  waiting_ai: 'brand',
  succeeded: 'success',
  partial: 'warning',
  waiting_approval: 'proposal',
  skipped: 'secondary',
  failed: 'destructive',
  blocked: 'destructive',
};

export interface FlowRiskSummary {
  readonly maxRisk: FlowRisk;
  readonly autoCount: number;
  readonly proposalCount: number;
  readonly aiCount: number;
  readonly batchProposalCount: number;
  readonly singleProposalCount: number;
}

const RISK_RANK: Readonly<Record<FlowRisk, number>> = { R0: 0, R1: 1, R2: 2, R3: 3 };

export function computeFlowRiskSummary(steps: readonly Pick<FlowStep, 'actionType'>[]): FlowRiskSummary {
  let maxRisk: FlowRisk = 'R0';
  let autoCount = 0;
  let proposalCount = 0;
  let aiCount = 0;
  let batchProposalCount = 0;
  let singleProposalCount = 0;

  for (const step of steps) {
    const meta = FLOW_ACTION_CATALOG[step.actionType];
    if (!meta) continue;
    if (RISK_RANK[meta.risk] > RISK_RANK[maxRisk]) maxRisk = meta.risk;
    if (meta.mode === 'auto') autoCount += 1;
    else if (meta.mode === 'ai') aiCount += 1;
    else {
      proposalCount += 1;
      if (meta.batchEligible) batchProposalCount += 1;
      else singleProposalCount += 1;
    }
  }
  return { maxRisk, autoCount, proposalCount, aiCount, batchProposalCount, singleProposalCount };
}

export function isConfidentialTrigger(triggerEvent: string): boolean {
  const meta = FLOW_TRIGGER_CATALOG[triggerEvent as FlowTriggerEvent];
  return meta?.confidential ?? false;
}

export function getAllowedOpsForFieldKind(kind: FlowFieldKind): readonly FlowConditionOp[] {
  switch (kind) {
    case 'decimal':
    case 'number':
      return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'is_set', 'is_empty'];
    case 'boolean':
      return ['eq', 'neq', 'is_set', 'is_empty'];
    case 'string':
      return ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'starts_with', 'is_set', 'is_empty'];
  }
}

export interface NestedConditionGroup {
  readonly kind: 'group';
  readonly combinator: 'and' | 'or';
  readonly rules: readonly FlowConditionLeaf[];
}

export function extractFlatConditionRules(raw: Record<string, unknown>): {
  combinator: 'and' | 'or';
  rules: FlowConditionLeaf[];
  nestedGroups: NestedConditionGroup[];
} {
  const combinator = raw.combinator === 'or' ? 'or' : 'and';
  const rawRules = Array.isArray(raw.rules) ? raw.rules : [];
  const rules: FlowConditionLeaf[] = [];
  const nestedGroups: NestedConditionGroup[] = [];
  for (const item of rawRules) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind === 'rule' && typeof rec.field === 'string' && typeof rec.op === 'string') {
      rules.push({
        kind: 'rule',
        field: rec.field,
        op: rec.op as FlowConditionOp,
        ...(rec.value !== undefined ? { value: rec.value as FlowConditionLeaf['value'] } : {}),
      });
    } else if (rec.kind === 'group' && Array.isArray(rec.rules)) {
      const groupLeaves: FlowConditionLeaf[] = [];
      for (const child of rec.rules) {
        if (!child || typeof child !== 'object') continue;
        const c = child as Record<string, unknown>;
        if (c.kind === 'rule' && typeof c.field === 'string' && typeof c.op === 'string') {
          groupLeaves.push({
            kind: 'rule',
            field: c.field,
            op: c.op as FlowConditionOp,
            ...(c.value !== undefined ? { value: c.value as FlowConditionLeaf['value'] } : {}),
          });
        }
      }
      if (groupLeaves.length > 0) {
        nestedGroups.push({
          kind: 'group',
          combinator: rec.combinator === 'or' ? 'or' : 'and',
          rules: groupLeaves,
        });
      }
    }
  }
  return { combinator, rules, nestedGroups };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FlowStepLinkTarget =
  | { readonly kind: 'proposal'; readonly to: '/$slug/inbox/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'task'; readonly to: '/$slug/tasks/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'project'; readonly to: '/$slug/projects/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'deal'; readonly to: '/$slug/deals/$dealId'; readonly params: { slug: string; dealId: string } };

export function buildStepDeepLink(slug: string, step: FlowStepRunView): FlowStepLinkTarget | null {
  if (step.proposalId && UUID_RE.test(step.proposalId)) {
    return { kind: 'proposal', to: '/$slug/inbox/$id', params: { slug, id: step.proposalId } };
  }
  const out = step.outputSummary ?? {};
  if (typeof out.taskId === 'string' && UUID_RE.test(out.taskId)) {
    return { kind: 'task', to: '/$slug/tasks/$id', params: { slug, id: out.taskId } };
  }
  if (typeof out.projectId === 'string' && UUID_RE.test(out.projectId)) {
    return { kind: 'project', to: '/$slug/projects/$id', params: { slug, id: out.projectId } };
  }
  if (typeof out.dealId === 'string' && UUID_RE.test(out.dealId)) {
    return { kind: 'deal', to: '/$slug/deals/$dealId', params: { slug, dealId: out.dealId } };
  }
  return null;
}

export function flowI18nKey(dotted: string): string {
  return dotted.replaceAll('.', '_');
}

export function formatSummaryEntries(summary: Record<string, unknown> | null | undefined): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  if (!summary) return entries;
  for (const [key, val] of Object.entries(summary)) {
    if (val === null || val === undefined) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      const str = String(val);
      entries.push({ key, value: str.length > 120 ? `${str.slice(0, 117)}...` : str });
    }
  }
  return entries.slice(0, 6);
}
