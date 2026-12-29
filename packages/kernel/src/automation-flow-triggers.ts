// SPDX-License-Identifier: AGPL-3.0-only
// Outbox payload normalizers and trigger metadata registry for Ludy Flows
// (#13408, Refs #13365, docs/plan/ludy-flows.md §3).
import type { FlowTriggerEvent } from '@ludy/kernel-contract';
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
