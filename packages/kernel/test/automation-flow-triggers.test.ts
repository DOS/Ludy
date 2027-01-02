// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Flows outbox trigger normalizers (#13571).
import { describe, expect, it } from 'vitest';
import {
  getDefaultFlowTriggerConfig,
  validateFlowTriggerConfig,
  zFlowSteps,
} from '@ludy/kernel-contract';
import {
  evaluateFlowConditions,
  validateConditionFields,
} from '../src/automation-flow-dsl.ts';
import { FLOW_STARTER_TEMPLATE_BY_KEY } from '../src/automation-flow-templates.ts';
import {
  ADVANCE_OVERDUE_BUCKET_KEYS,
  BANK_BALANCE_DRIFT_BUCKET_KEYS,
  FLOW_TRIGGER_SPECS,
  FX_REVALUATION_DESTINATIONS,
  PAYABLE_OVERDUE_BUCKET_KEYS,
  SIGN_ATTENTION_REASONS,
  SIGN_STUCK_VIEWED_HOURS,
  SIGN_STUCK_VIEWED_MS,
  STOCK_LOW_BUCKET_KEYS,
  TAX_DEADLINE_BUCKET_KEYS,
  advanceOverdueBucket,
  bankBalanceDriftBucket,
  evaluateMonthEndWindow,
  formatAdvanceOverdueBucketLabel,
  formatBankBalanceDriftBucketLabel,
  formatBankBalanceLikelyCauseLabel,
  formatFxRevaluationDestinationLabel,
  formatMonthEndWindowLabel,
  formatPayableOverdueBucketLabel,
  formatStockLowBucketLabel,
  formatTaxDeadlineBucketLabel,
  monthEndPeriodBounds,
  normalizeTriggerEvent,
  stockLowBucket,
  taxDeadlineBucket,
} from '../src/automation-flow-triggers.ts';

const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '00000000-0000-4000-8000-000000000011';
const STAGE_A = '00000000-0000-4000-8000-000000000021';
const STAGE_B = '00000000-0000-4000-8000-000000000022';
const STAGE_C = '00000000-0000-4000-8000-000000000023';

describe('normalizeTriggerEvent crm.deal.stage_changed (#13571)', () => {
  it('reads canonical toStageId (and snake_case to_stage_id) while preserving stageId compatibility', () => {
    const camel = normalizeTriggerEvent('crm.deal.stage_changed', {
      dealId: DEAL_ID,
      partyId: PARTY_ID,
      fromStageId: STAGE_A,
      toStageId: STAGE_B,
      stageId: STAGE_C,
      stageKind: 'open',
    });
    expect(camel.ids).toEqual({
      dealId: DEAL_ID,
      partyId: PARTY_ID,
      fromStageId: STAGE_A,
      toStageId: STAGE_B,
      stageId: STAGE_B,
    });
    expect(camel.scalars).toEqual({ stageKind: 'open' });

    const snake = normalizeTriggerEvent('crm.deal.stage_changed', {
      deal_id: DEAL_ID,
      party_id: PARTY_ID,
      from_stage_id: STAGE_A,
      to_stage_id: STAGE_B,
      stage_kind: 'won',
    });
    expect(snake.ids.toStageId).toBe(STAGE_B);
    expect(snake.ids.stageId).toBe(STAGE_B);
    expect(snake.ids.fromStageId).toBe(STAGE_A);
    expect(snake.scalars.stageKind).toBe('won');
  });

  it('falls back to legacy stageId/stage_id when toStageId is absent and returns null when neither is present', () => {
    const legacy = normalizeTriggerEvent('crm.deal.stage_changed', {
      dealId: DEAL_ID,
      fromStageId: STAGE_A,
      stageId: STAGE_B,
    });
    expect(legacy.ids.toStageId).toBe(STAGE_B);
    expect(legacy.ids.stageId).toBe(STAGE_B);

    const minimal = normalizeTriggerEvent('crm.deal.stage_changed', {
      dealId: DEAL_ID,
    });
    expect(minimal.ids.toStageId).toBeNull();
    expect(minimal.ids.stageId).toBeNull();
  });
});

describe('Wave 37-1 finance budget alert & recurring expense triggers (#13751)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000030';
  const TEMPLATE_ID = '00000000-0000-4000-8000-000000000040';

  it('normalizes finance.expense_budget.threshold_crossed without PII fields', () => {
    const camel = normalizeTriggerEvent('finance.expense_budget.threshold_crossed', {
      legalEntityId: ENTITY_ID,
      month: '2026-12',
      regime: 'tt133',
      currency: 'VND',
      category: 'ads',
      status: 'warning',
      threshold: 80,
      warningPct: 80,
      percentUsed: '85.4',
      budgetAmount: '10000000',
      actualAmount: '8540000',
      remainingAmount: '1460000',
      totalBudget: '50000000',
      totalActual: '30000000',
      partyName: 'Should Be Ignored',
      taxCode: '0123456789',
      label: 'Secret Label',
    });
    expect(camel.recordId).toBe(ENTITY_ID);
    expect(camel.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(camel.scalars).toEqual({
      month: '2026-12',
      regime: 'tt133',
      currency: 'VND',
      category: 'ads',
      status: 'warning',
      threshold: 80,
      warningPct: 80,
      percentUsed: '85.4',
      budgetAmount: '10000000',
      actualAmount: '8540000',
      remainingAmount: '1460000',
      totalBudget: '50000000',
      totalActual: '30000000',
    });
    const specFields = Object.keys(FLOW_TRIGGER_SPECS['finance.expense_budget.threshold_crossed'].fields);
    expect(specFields.every((k) => k.startsWith('budget.'))).toBe(true);
    expect(specFields).not.toContain('budget.label');
    expect(specFields).not.toContain('party.name');

    const snake = normalizeTriggerEvent('finance.expense_budget.threshold_crossed', {
      legal_entity_id: ENTITY_ID,
      period_ym: '2026-11',
      category: 'rent',
      status: 'over',
      threshold: 100,
      warning_pct: 80,
      percent_used: '112.5',
      budget_amount: '20000000',
      actual_amount: '22500000',
      remaining_amount: '-2500000',
      total_budget: '60000000',
      total_actual: '62500000',
    });
    expect(snake.ids.legalEntityId).toBe(ENTITY_ID);
    expect(snake.scalars.month).toBe('2026-11');
    expect(snake.scalars.percentUsed).toBe('112.5');
    expect(snake.scalars.warningPct).toBe(80);

    const numericPct = normalizeTriggerEvent('finance.expense_budget.threshold_crossed', {
      legalEntityId: ENTITY_ID,
      month: '2026-12',
      category: 'ads',
      status: 'warning',
      percentUsed: 85.4,
    });
    expect(numericPct.scalars.percentUsed).toBe('85.4');
  });

  it('normalizes finance.recurring_expense.due and excludes raw template label from spec', () => {
    const camel = normalizeTriggerEvent('finance.recurring_expense.due', {
      templateId: TEMPLATE_ID,
      legalEntityId: ENTITY_ID,
      month: '2026-12',
      voucherDate: '2026-12-05',
      label: 'Office rent landlord name',
    });
    expect(camel.recordId).toBe(TEMPLATE_ID);
    expect(camel.ids).toEqual({ templateId: TEMPLATE_ID, legalEntityId: ENTITY_ID });
    expect(camel.scalars).toEqual({ month: '2026-12', voucherDate: '2026-12-05' });

    const snake = normalizeTriggerEvent('finance.recurring_expense.due', {
      template_id: TEMPLATE_ID,
      legal_entity_id: ENTITY_ID,
      period_ym: '2026-12',
      voucher_date: '2026-12-05',
    });
    expect(snake.ids).toEqual({ templateId: TEMPLATE_ID, legalEntityId: ENTITY_ID });
    expect(snake.scalars).toEqual({ month: '2026-12', voucherDate: '2026-12-05' });

    const specFields = Object.keys(FLOW_TRIGGER_SPECS['finance.recurring_expense.due'].fields);
    expect(specFields).not.toContain('recurring.label');
  });

  it('registers both starter templates with zero em dashes, proposal-only vouchers, and no Ask Ly buttons', () => {
    const budgetTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('expense_budget_threshold_alert');
    const recurringTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('recurring_expense_due_voucher_draft');
    expect(budgetTpl).toBeDefined();
    expect(recurringTpl).toBeDefined();

    for (const tpl of [budgetTpl!, recurringTpl!]) {
      const joined = `${tpl.titleVi}\n${tpl.titleEn}\n${tpl.descriptionVi}\n${tpl.descriptionEn}`;
      expect(joined).not.toContain('\u2014');
      expect(joined.toLowerCase()).not.toContain('hỏi ly');
      expect(joined.toLowerCase()).not.toContain('ask ly');
      expect(tpl.triggerType).toBe('schedule');
      expect(tpl.requiredModules).toEqual(['finance']);
    }

    const budgetSteps = budgetTpl!.buildSteps({ builtinKey: 'default' });
    expect(budgetSteps[0]?.kind).toBe('ai');
    expect(budgetSteps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(budgetSteps[0]?.config.purpose).toBe('finance.budget_alert');
    expect(budgetSteps[1]?.actionType).toBe('kernel.notification.dispatch');

    const recurringSteps = recurringTpl!.buildSteps({ builtinKey: 'default' });
    expect(recurringSteps).toHaveLength(1);
    expect(recurringSteps[0]?.kind).toBe('action');
    expect(recurringSteps[0]?.actionType).toBe('finance.voucher.record');
    expect(recurringTpl!.hasAiStep).toBe(false);
  });
});

describe('normalizeTriggerEvent HR lifecycle triggers (#13754)', () => {
  const EMP_ID = '00000000-0000-4000-8000-000000000101';
  const TERM_ID = '00000000-0000-4000-8000-000000000102';
  const ENTITY_ID = '00000000-0000-4000-8000-000000000103';

  it('normalizes hr.probation.ending_soon with non-PII IDs and bucket scalars only', () => {
    const res = normalizeTriggerEvent('hr.probation.ending_soon', {
      employeeId: EMP_ID,
      employmentId: TERM_ID,
      legalEntityId: ENTITY_ID,
      dueDate: '2026-12-31',
      daysLeft: 12,
      daysLeftBucket: 'd14',
      displayName: 'Should Be Ignored',
      baseWage: '50000000',
    });
    expect(res.recordId).toBe(EMP_ID);
    expect(res.ids).toEqual({
      employeeId: EMP_ID,
      employmentId: TERM_ID,
      legalEntityId: ENTITY_ID,
    });
    expect(res.scalars).toEqual({
      daysLeft: 12,
      daysLeftBucket: 'd14',
      dueDate: '2026-12-31',
      latestDecision: null,
    });
    expect(JSON.stringify(res)).not.toContain('Should Be Ignored');
    expect(JSON.stringify(res)).not.toContain('50000000');
  });

  it('normalizes hr.contract.expiring_soon including Art. 20(2) sequence and cap flag', () => {
    const res = normalizeTriggerEvent('hr.contract.expiring_soon', {
      employee_id: EMP_ID,
      employment_id: TERM_ID,
      legal_entity_id: ENTITY_ID,
      due_date: '2027-01-20',
      days_left: 25,
      days_left_bucket: 'd30',
      fixed_term_sequence: 2,
      consecutive_fixed_term_count: 2,
      art20_cap_reached: true,
    });
    expect(res.recordId).toBe(EMP_ID);
    expect(res.ids).toEqual({
      employeeId: EMP_ID,
      employmentId: TERM_ID,
      legalEntityId: ENTITY_ID,
    });
    expect(res.scalars).toEqual({
      daysLeft: 25,
      daysLeftBucket: 'd30',
      dueDate: '2027-01-20',
      contractType: null,
      termMonths: null,
      fixedTermSequence: 2,
      consecutiveFixedTermCount: 2,
      art20CapReached: true,
    });
  });
});

describe('Wave 38-3 PDPL-safe hr.approval.waiting & hr.payslip.published flows (#13796)', () => {
  const REQUEST_ID = '00000000-0000-4000-8000-000000000201';
  const ENTITY_ID = '00000000-0000-4000-8000-000000000202';
  const MANAGER_ID = '00000000-0000-4000-8000-000000000203';

  it('marks hr.approval.waiting and hr.payslip.published confidential and exposes only content-free approval filters', () => {
    expect(FLOW_TRIGGER_SPECS['hr.approval.waiting'].confidential).toBe(true);
    expect(FLOW_TRIGGER_SPECS['hr.approval.waiting'].module).toBe('hr');
    expect(Object.keys(FLOW_TRIGGER_SPECS['hr.approval.waiting'].fields).sort()).toEqual([
      'approval.legalEntityId',
      'approval.requestKind',
    ]);

    expect(FLOW_TRIGGER_SPECS['hr.payslip.published'].confidential).toBe(true);
    expect(FLOW_TRIGGER_SPECS['hr.payslip.published'].module).toBe('hr');
  });

  it('normalizes hr.approval.waiting (camelCase & snake_case) while dropping manager IDs and any PII fields', () => {
    const camel = normalizeTriggerEvent('hr.approval.waiting', {
      requestKind: 'salary_advance',
      requestId: REQUEST_ID,
      legalEntityId: ENTITY_ID,
      branchManagerUserId: MANAGER_ID,
      departmentManagerUserId: MANAGER_ID,
      employeeName: 'Nguyen Van A',
      salary: '35000000',
      email: 'a@example.test',
      cccd: 'ID-SYNTHETIC-001',
      reason: 'Medical emergency',
    });
    expect(camel.recordId).toBe(REQUEST_ID);
    expect(camel.ids).toEqual({ requestId: REQUEST_ID, legalEntityId: ENTITY_ID });
    expect(camel.scalars).toEqual({ requestKind: 'salary_advance' });
    const serialized = JSON.stringify(camel);
    expect(serialized).not.toContain(MANAGER_ID);
    expect(serialized).not.toContain('Nguyen Van A');
    expect(serialized).not.toContain('35000000');
    expect(serialized).not.toContain('a@example.test');
    expect(serialized).not.toContain('ID-SYNTHETIC-001');
    expect(serialized).not.toContain('Medical emergency');

    const snake = normalizeTriggerEvent('hr.approval.waiting', {
      request_kind: 'leave',
      request_id: REQUEST_ID,
      legal_entity_id: ENTITY_ID,
      branch_manager_user_id: MANAGER_ID,
    });
    expect(snake.ids).toEqual({ requestId: REQUEST_ID, legalEntityId: ENTITY_ID });
    expect(snake.scalars).toEqual({ requestKind: 'leave' });
    expect(JSON.stringify(snake)).not.toContain(MANAGER_ID);
  });

  it('registers hr_approval_waiting_notify and hr_payslip_published_close_tasks as deterministic zero-AI zero-PII starter templates', () => {
    const apprTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('hr_approval_waiting_notify');
    const slipTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('hr_payslip_published_close_tasks');
    expect(apprTpl).toBeDefined();
    expect(slipTpl).toBeDefined();
    expect(apprTpl!.triggerEvent).toBe('hr.approval.waiting');
    expect(slipTpl!.triggerEvent).toBe('hr.payslip.published');

    for (const tpl of [apprTpl!, slipTpl!]) {
      expect(tpl.category).toBe('operations_hr');
      expect(tpl.triggerType).toBe('event');
      expect(tpl.requiredModules).toEqual(['hr']);
      expect(tpl.hasAiStep).toBe(false);

      const copy = `${tpl.titleVi}\n${tpl.titleEn}\n${tpl.descriptionVi}\n${tpl.descriptionEn}`;
      expect(copy).not.toContain('\u2014');
      expect(copy.toLowerCase()).not.toContain('hỏi ly');
      expect(copy.toLowerCase()).not.toContain('ask ly');

      const steps = tpl.buildSteps({ builtinKey: 'default' });
      expect(steps.every((s) => s.kind === 'action')).toBe(true);
      const serializedSteps = JSON.stringify(steps);
      expect(serializedSteps).not.toContain('{{trigger.');
      expect(serializedSteps).not.toContain('\u2014');
      expect(serializedSteps.toLowerCase()).not.toContain('hỏi ly');
      expect(serializedSteps.toLowerCase()).not.toContain('ask ly');
      expect(serializedSteps).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    }
  });
});

describe('Wave 38-2 bank import & GDT portal list triggers (#13795)', () => {
  const IMPORT_ID = '00000000-0000-4000-8000-000000000201';
  const LIST_ID = '00000000-0000-4000-8000-000000000202';

  it('normalizes finance.bank.imported without raw bank account numbers or secrets', () => {
    const camel = normalizeTriggerEvent('finance.bank.imported', {
      importId: IMPORT_ID,
      bankAccount: '112100009999',
      ambiguous: 4,
      conflicts: 1,
      secret: 'should-be-dropped',
    });
    expect(camel.recordId).toBe(IMPORT_ID);
    expect(camel.ids).toEqual({ importId: IMPORT_ID });
    expect(camel.scalars).toEqual({ ambiguous: 4, conflicts: 1 });
    expect(JSON.stringify(camel)).not.toContain('112100009999');
    expect(JSON.stringify(camel)).not.toContain('should-be-dropped');

    const snake = normalizeTriggerEvent('finance.bank.imported', {
      import_id: IMPORT_ID,
      bank_account: '112100008888',
      ambiguous: 2,
    });
    expect(snake.recordId).toBe(IMPORT_ID);
    expect(snake.ids).toEqual({ importId: IMPORT_ID });
    expect(snake.scalars).toEqual({ ambiguous: 2, conflicts: null });
    expect(JSON.stringify(snake)).not.toContain('112100008888');

    const specFields = Object.keys(FLOW_TRIGGER_SPECS['finance.bank.imported'].fields);
    expect(specFields.every((k) => k.startsWith('bankImport.'))).toBe(true);
    expect(specFields).not.toContain('bankImport.bankAccount');
    expect(specFields).not.toContain('bankImport.counterpartyAccount');
    expect(specFields).not.toContain('bankImport.description');
  });

  it('normalizes finance.portal_list.recorded without tax codes, filenames, or credentials', () => {
    const camel = normalizeTriggerEvent('finance.portal_list.recorded', {
      listId: LIST_ID,
      buyerTaxCode: '0312345678',
      filename: 'secret-gdt.xlsx',
      error: 'raw error text',
      password: 'gdt-password',
    });
    expect(camel.recordId).toBe(LIST_ID);
    expect(camel.ids).toEqual({ listId: LIST_ID });
    expect(camel.scalars).toEqual({});
    expect(JSON.stringify(camel)).not.toContain('0312345678');
    expect(JSON.stringify(camel)).not.toContain('secret-gdt.xlsx');
    expect(JSON.stringify(camel)).not.toContain('gdt-password');

    const snake = normalizeTriggerEvent('finance.portal_list.recorded', {
      list_id: LIST_ID,
    });
    expect(snake.recordId).toBe(LIST_ID);
    expect(snake.ids).toEqual({ listId: LIST_ID });

    const specFields = Object.keys(FLOW_TRIGGER_SPECS['finance.portal_list.recorded'].fields);
    expect(specFields.every((k) => k.startsWith('portalList.'))).toBe(true);
    expect(specFields).not.toContain('portalList.buyerTaxCode');
    expect(specFields).not.toContain('portalList.filename');
    expect(specFields).not.toContain('portalList.error');
  });

  it('registers both Wave 38-2 starter templates as zero-setup R1 review tasks with AI-off fallback and zero em dashes', () => {
    const bankTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('bank_import_triage_review');
    const portalTpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('portal_list_reconcile_review');
    expect(bankTpl).toBeDefined();
    expect(portalTpl).toBeDefined();

    for (const tpl of [bankTpl!, portalTpl!]) {
      const joined = `${tpl.titleVi}\n${tpl.titleEn}\n${tpl.descriptionVi}\n${tpl.descriptionEn}`;
      expect(joined).not.toContain('\u2014');
      expect(joined.toLowerCase()).not.toContain('hỏi ly');
      expect(joined.toLowerCase()).not.toContain('ask ly');
      expect(tpl.triggerType).toBe('event');
      expect(tpl.requiredModules).toEqual(['finance']);
      expect(tpl.hasAiStep).toBe(true);

      const steps = tpl.buildSteps({ builtinKey: 'default' });
      expect(steps).toHaveLength(2);
      const firstStep = steps[0];
      expect(firstStep?.kind).toBe('ai');
      expect(firstStep?.actionType).toBe('ai.summarize');
      expect(firstStep?.onAiUnavailable).toBe('use_deterministic_fallback');
      const fallbackText = firstStep?.config.fallbackText;
      expect(typeof fallbackText).toBe('string');
      expect((fallbackText as string).length).toBeLessThanOrEqual(600);
      expect(steps[1]?.kind).toBe('action');
      expect(steps[1]?.actionType).toBe('kernel.flow.create_task');
    }

    expect(bankTpl!.triggerEvent).toBe('finance.bank.imported');
    expect(portalTpl!.triggerEvent).toBe('finance.portal_list.recorded');
  });
});

describe('Wave 38-4 sign.installment.due trigger & starter template (#13797)', () => {
  const INST_ID = '00000000-0000-4000-8000-000000000071';
  const ENV_ID = '00000000-0000-4000-8000-000000000072';

  it('normalizes sign.installment.due with decimal string amount and zero PII', () => {
    const res = normalizeTriggerEvent('sign.installment.due', {
      installment_id: INST_ID,
      envelope_id: ENV_ID,
      seq: 2,
      amount: '123456789012.5',
      currency: 'VND',
      due_date: '2026-12-25',
      days_until_due: -4,
      overdue_days: 4,
      bucket: 'overdue',
      signerName: 'SECRET-PII-NAME',
      memoToken: 'CK-SECRET99',
    });
    expect(res.recordId).toBe(INST_ID);
    expect(res.ids).toEqual({
      installmentId: INST_ID,
      envelopeId: ENV_ID,
    });
    expect(res.scalars).toEqual({
      seq: 2,
      amount: '123456789012.5',
      currency: 'VND',
      dueDate: '2026-12-25',
      bucket: 'overdue',
      daysUntilDue: -4,
      overdueDays: 4,
    });
    expect(typeof res.scalars.amount).toBe('string');
    expect(JSON.stringify(res)).not.toContain('SECRET-PII-NAME');
    expect(JSON.stringify(res)).not.toContain('CK-SECRET99');
  });

  it('declares decimal kind for installment.amount and zero PII fields in FLOW_TRIGGER_SPECS', () => {
    const spec = FLOW_TRIGGER_SPECS['sign.installment.due'];
    expect(spec.module).toBe('sign');
    expect(spec.confidential).toBe(true);
    expect(spec.fields['installment.amount']).toEqual({ kind: 'decimal' });
    expect(spec.fields['installment.bucket']).toEqual({ kind: 'string' });
    expect(spec.fields['installment.overdueDays']).toEqual({ kind: 'number' });
    expect(spec.fields['envelope.sourceKind']).toEqual({ kind: 'string' });
    expect(Object.keys(spec.fields).some((k) => /email|name|memo|bank/i.test(k))).toBe(false);
  });

  it('registers sign_installment_due_followup with optional metered ai.draft fallback and zero auto-send', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_installment_due_followup');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.installment.due');
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(true);
    expect(tpl!.titleVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleVi).not.toMatch(/Hỏi\s+Ly/i);
    expect(tpl!.titleEn).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.draft',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.purpose).toBe('sign_installment_reminder');
    expect(steps[0]?.config.language).toBe('vi');
    expect(steps[0]?.config.includeSubject).toBe(true);
    expect(steps[1]?.kind).toBe('action');
    expect(steps[2]?.kind).toBe('action');
    expect(String(steps[1]?.config.description ?? '')).toContain('{{steps.draft_installment_reminder.body}}');
    expect(String(steps[1]?.config.description ?? '')).toContain('KHÔNG tự động gửi');
  });

  it('registers zero-setup R1 AI-off sign_envelope_expiring_soon_review template without auto-send', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_envelope_expiring_soon_review');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.envelope.expiring_soon');
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerConfig).toEqual({ withinDays: 3 });
    expect(tpl!.titleVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleVi).not.toMatch(/Hỏi\s+Ly/i);
    expect(tpl!.titleEn).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.every((s) => s.kind === 'action')).toBe(true);
  });

  it('normalizes sign.envelope.attention_needed while dropping untrusted counterparty prose (#14046)', () => {
    const spec = FLOW_TRIGGER_SPECS['sign.envelope.attention_needed'];
    expect(spec.module).toBe('sign');
    expect(spec.confidential).toBe(true);
    expect(spec.fields).toEqual({
      'envelope.id': { kind: 'string' },
      'envelope.reason': { kind: 'string' },
      'envelope.sourceKind': { kind: 'string' },
      'envelope.confidential': { kind: 'boolean' },
      'envelope.openChangeRequestCount': { kind: 'number' },
      'envelope.daysSinceEvent': { kind: 'number' },
      'envelope.bucket': { kind: 'string' },
    });

    const envId = '00000000-0000-4000-8000-000000000146';
    const ref = normalizeTriggerEvent('sign.envelope.attention_needed', {
      envelopeId: envId,
      reason: 'change_request_open',
      openChangeRequestCount: 2.9,
      daysSinceEvent: 1.7,
      bucket: '20261230141530123',
      sourceKind: 'crm_quote',
      comment: 'TOXIC-COUNTERPARTY-COMMENT',
      clauseExcerpt: 'TOXIC-CLAUSE-EXCERPT',
      authorLabel: 'Evil Corp',
      title: 'Confidential Title',
      email: 'bad@example.com',
    });
    expect(ref.recordId).toBe(envId);
    expect(ref.ids).toEqual({ envelopeId: envId });
    expect(ref.scalars).toEqual({
      reason: 'change_request_open',
      openChangeRequestCount: 2,
      daysSinceEvent: 1,
      bucket: '20261230141530123',
    });

    const badRef = normalizeTriggerEvent('sign.envelope.attention_needed', {
      envelopeId: envId,
      reason: 'injected_reason',
      openChangeRequestCount: -3,
      daysSinceEvent: -1,
      bucket: 'bad bucket; DROP TABLE',
    });
    expect(badRef.scalars).toEqual({
      reason: null,
      openChangeRequestCount: null,
      daysSinceEvent: null,
      bucket: null,
    });
  });

  it('registers zero-setup R1 AI-off sign_declined_or_change_request_recovery template without auto-send (#14046)', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_declined_or_change_request_recovery');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.envelope.attention_needed');
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerConfig).toEqual({ lookbackDays: 14 });
    expect(tpl!.conditions).toEqual({
      combinator: 'and',
      rules: [
        {
          kind: 'rule',
          field: 'envelope.reason',
          op: 'in',
          value: ['declined', 'change_request_open'],
        },
      ],
    });
    const allowlist = FLOW_TRIGGER_SPECS['sign.envelope.attention_needed'].fields;
    expect(validateConditionFields(tpl!.conditions, allowlist)).toBeNull();
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'declined']]), allowlist)).toBe(true);
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'change_request_open']]), allowlist)).toBe(true);
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'stuck_viewed']]), allowlist)).toBe(false);
    expect(tpl!.titleVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionVi).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.descriptionEn).not.toMatch(/[\u2013\u2014]/);
    expect(tpl!.titleVi).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(tpl!.titleEn).not.toMatch(/Ask\s+(Vy|Ly|Uy|Dy|My|Ty)/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.every((s) => s.kind === 'action')).toBe(true);
    const taskDesc = String(steps[0]?.config.description ?? '');
    expect(taskDesc).not.toMatch(/comment|clause|author|title/i);
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });

  it('supports stuck_viewed (>=48h) in sign.envelope.attention_needed and registers sign_stuck_viewed_nudge (#14061)', () => {
    expect(SIGN_STUCK_VIEWED_HOURS).toBe(48);
    expect(SIGN_STUCK_VIEWED_MS).toBe(48 * 3_600_000);
    expect(SIGN_ATTENTION_REASONS).toEqual(['declined', 'change_request_open', 'stuck_viewed']);

    const envId = '00000000-0000-4000-8000-000000014061';
    const ref = normalizeTriggerEvent('sign.envelope.attention_needed', {
      envelopeId: envId,
      reason: 'stuck_viewed',
      openChangeRequestCount: 0,
      daysSinceEvent: 2.8,
      bucket: '20261228',
      sourceKind: 'crm_quote',
      comment: 'TOXIC-COUNTERPARTY-COMMENT',
      clauseExcerpt: 'TOXIC-CLAUSE-EXCERPT',
      authorLabel: 'Evil Corp',
      title: 'Confidential Title',
      email: 'bad@example.com',
    });
    expect(ref.recordId).toBe(envId);
    expect(ref.ids).toEqual({ envelopeId: envId });
    expect(ref.scalars).toEqual({
      reason: 'stuck_viewed',
      openChangeRequestCount: 0,
      daysSinceEvent: 2,
      bucket: '20261228',
    });

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_stuck_viewed_nudge');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.envelope.attention_needed');
    expect(tpl!.category).toBe('sales_contracts');
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(true);
    expect(tpl!.triggerConfig).toEqual({});

    const allowlist = FLOW_TRIGGER_SPECS['sign.envelope.attention_needed'].fields;
    expect(validateConditionFields(tpl!.conditions, allowlist)).toBeNull();
    expect(tpl!.conditions).toEqual({
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'envelope.reason', op: 'eq', value: 'stuck_viewed' }],
    });
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'stuck_viewed']]), allowlist)).toBe(true);
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'declined']]), allowlist)).toBe(false);
    expect(evaluateFlowConditions(tpl!.conditions, new Map([['envelope.reason', 'change_request_open']]), allowlist)).toBe(false);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/(?:^|[^\p{L}])Hỏi\s+\p{L}+/iu);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.draft',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.purpose).toBe('internal_note');
    expect(steps[0]?.config.coworkerKey).toBe('gm');
    expect(String(steps[0]?.config.fallbackSubject ?? '').length).toBeGreaterThan(0);
    expect(String(steps[0]?.config.fallbackBody ?? '')).toContain('KHÔNG tự động gửi');
    const taskDesc = String(steps[1]?.config.description ?? '');
    expect(taskDesc).not.toMatch(/comment|clause|author|title/i);
    expect(taskDesc).toContain('KHÔNG tự động gửi');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });
});

describe('Wave 40-5 finance.month_end.approaching trigger & starter template (#13969)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000081';

  it('evaluates leadDays and graceDaysAfter windows including leap years and year rollover', () => {
    expect(evaluateMonthEndWindow('2026-12-25', { leadDays: 5, graceDaysAfter: 5 })).toEqual([]);
    expect(evaluateMonthEndWindow('2026-12-26', { leadDays: 5, graceDaysAfter: 5 })).toEqual([
      {
        period: '2026-12',
        monthFrom: '2026-12-01',
        monthNext: '2027-01-01',
        monthEndDate: '2026-12-31',
        daysUntilEnd: 5,
        window: 'd7',
      },
    ]);
    // Human-readable countdown uses exact daysUntilEnd, never the bucket upper bound (e.g. 5 days left in d7).
    expect(formatMonthEndWindowLabel(5, 'vi')).toBe('còn 5 ngày');
    expect(formatMonthEndWindowLabel(5, 'en')).toBe('5 days left');
    expect(formatMonthEndWindowLabel(1, 'vi')).toBe('còn 1 ngày');
    expect(formatMonthEndWindowLabel(1, 'en')).toBe('1 day left');
    expect(formatMonthEndWindowLabel(0, 'vi')).toBe('cuối kỳ');
    expect(formatMonthEndWindowLabel(0, 'en')).toBe('month end');
    expect(formatMonthEndWindowLabel(-1, 'vi')).toBe('sau cuối kỳ');
    expect(formatMonthEndWindowLabel(-1, 'en')).toBe('post month end');
    expect(evaluateMonthEndWindow('2026-12-28', { leadDays: 5, graceDaysAfter: 5 })[0]?.window).toBe('d3');
    expect(evaluateMonthEndWindow('2026-12-30', { leadDays: 5, graceDaysAfter: 5 })[0]?.window).toBe('d1');
    expect(evaluateMonthEndWindow('2026-12-31', { leadDays: 5, graceDaysAfter: 5 })[0]?.window).toBe('d0');

    // Year rollover grace window
    expect(evaluateMonthEndWindow('2027-01-01', { leadDays: 5, graceDaysAfter: 5 })).toEqual([
      {
        period: '2026-12',
        monthFrom: '2026-12-01',
        monthNext: '2027-01-01',
        monthEndDate: '2026-12-31',
        daysUntilEnd: -1,
        window: 'post_end',
      },
    ]);
    expect(evaluateMonthEndWindow('2027-01-05', { leadDays: 5, graceDaysAfter: 5 })[0]?.daysUntilEnd).toBe(-5);
    expect(evaluateMonthEndWindow('2027-01-06', { leadDays: 5, graceDaysAfter: 5 })).toEqual([]);

    // Leap year vs non-leap year February
    expect(monthEndPeriodBounds('2028-02', '2028-02-29')).toEqual({
      period: '2028-02',
      monthFrom: '2028-02-01',
      monthNext: '2028-03-01',
      monthEndDate: '2028-02-29',
      daysUntilEnd: 0,
      window: 'd0',
    });
    expect(monthEndPeriodBounds('2027-02', '2027-02-28')?.monthEndDate).toBe('2027-02-28');

    // Clamping and zero offsets
    expect(evaluateMonthEndWindow('2026-12-31', { leadDays: 0, graceDaysAfter: 0 })[0]?.window).toBe('d0');
    expect(evaluateMonthEndWindow('2026-12-30', { leadDays: 0, graceDaysAfter: 0 })).toEqual([]);
    expect(evaluateMonthEndWindow('2026-12-16', { leadDays: 99, graceDaysAfter: 0 })[0]?.window).toBe('d15');
    expect(evaluateMonthEndWindow('2026-12-15', { leadDays: 99, graceDaysAfter: 0 })).toEqual([]);
    expect(evaluateMonthEndWindow('2027-02-30', { leadDays: 5, graceDaysAfter: 5 })).toEqual([]);
  });

  it('normalizes finance.month_end.approaching without trusting caller counts or secrets', () => {
    const res = normalizeTriggerEvent('finance.month_end.approaching', {
      legal_entity_id: ENTITY_ID,
      period_ym: '2026-12',
      window_bucket: 'd3',
      month_end_date: '2026-12-31',
      days_until_end: 3,
      pendingProposals: 999,
      bankAccount: '999988887777',
      taxCode: '0109998887',
      password: 'SECRET',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({
      period: '2026-12',
      window: 'd3',
      monthEndDate: '2026-12-31',
      daysUntilEnd: 3,
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('999988887777');
    expect(serialized).not.toContain('0109998887');
    expect(serialized).not.toContain('SECRET');

    const spec = FLOW_TRIGGER_SPECS['finance.month_end.approaching'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('monthEnd.'))).toBe(true);
    expect(Object.keys(spec.fields).some((k) => /account|password|tax|secret|name|email/i.test(k))).toBe(false);
  });

  it('registers zero-setup finance_month_end_kickoff template with AI-off fallback and zero auto-posting', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('finance_month_end_kickoff');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.month_end.approaching');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);
    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+Ly/i);
    expect(copy).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(typeof steps[0]?.config.fallbackText).toBe('string');
    expect(String(steps[0]?.config.fallbackText)).toContain('stockCloseLabel');
    expect(String(steps[0]?.config.fallbackText)).toContain('statusLabel');
    expect(String(steps[0]?.config.fallbackText)).toContain('windowLabel');
    expect(String(steps[1]?.config.title)).toContain('windowLabel');
    expect(steps[1]?.when).toEqual({
      kind: 'rule',
      field: 'monthEnd.isFirstWindowForPeriod',
      op: 'eq',
      value: true,
    });
    expect(steps.some((s) => /^finance\.(voucher|einvoice|period|vat|tax)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 41-1 finance.tax_deadline.approaching trigger & starter template (#14016)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000091';

  it('maps daysLeft cleanly into normalized buckets (d14, d7, d3, d1, overdue)', () => {
    expect([...TAX_DEADLINE_BUCKET_KEYS]).toEqual(['d14', 'd7', 'd3', 'd1', 'overdue']);
    expect(taxDeadlineBucket(15)).toBeNull();
    expect(taxDeadlineBucket(14)).toBe('d14');
    expect(taxDeadlineBucket(8)).toBe('d14');
    expect(taxDeadlineBucket(7)).toBe('d7');
    expect(taxDeadlineBucket(4)).toBe('d7');
    expect(taxDeadlineBucket(3)).toBe('d3');
    expect(taxDeadlineBucket(2)).toBe('d3');
    expect(taxDeadlineBucket(1)).toBe('d1');
    expect(taxDeadlineBucket(0)).toBe('d1');
    expect(taxDeadlineBucket(-1)).toBe('overdue');
    expect(taxDeadlineBucket(-45)).toBe('overdue');
    expect(taxDeadlineBucket(Number.NaN)).toBeNull();

    expect(formatTaxDeadlineBucketLabel('d14', 10, 'vi')).toBe('còn 10 ngày');
    expect(formatTaxDeadlineBucketLabel('d14', 10, 'en')).toBe('due in 10 days');
    expect(formatTaxDeadlineBucketLabel('d1', 1, 'en')).toBe('due in 1 day');
    expect(formatTaxDeadlineBucketLabel('d1', 0, 'vi')).toBe('hạn hôm nay');
    expect(formatTaxDeadlineBucketLabel('d1', 0, 'en')).toBe('due today');
    expect(formatTaxDeadlineBucketLabel('overdue', -3, 'vi')).toBe('quá hạn 3 ngày');
    expect(formatTaxDeadlineBucketLabel('overdue', -1, 'en')).toBe('overdue 1 day');
  });

  it('normalizes finance.tax_deadline.approaching without trusting caller amounts, counts, tax codes, or credentials', () => {
    const res = normalizeTriggerEvent('finance.tax_deadline.approaching', {
      legal_entity_id: ENTITY_ID,
      obligation: 'vat_return',
      period: '2026-12',
      due_date: '2027-01-20',
      bucket: 'd7',
      blockerCount: 99,
      estimatedAmountVnd: '50000000',
      taxCode: '0109998887',
      password: 'GDT_SECRET_PASSWORD',
      captchaToken: 'CAPTCHA_VAL',
      receiptNumber: 'RCPT-001',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({
      obligation: 'vat_return',
      period: '2026-12',
      dueDate: '2027-01-20',
      bucket: 'd7',
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('50000000');
    expect(serialized).not.toContain('0109998887');
    expect(serialized).not.toContain('GDT_SECRET_PASSWORD');
    expect(serialized).not.toContain('CAPTCHA_VAL');
    expect(serialized).not.toContain('RCPT-001');

    // Invalid bucket values are dropped to null.
    const invalidBucket = normalizeTriggerEvent('finance.tax_deadline.approaching', {
      legalEntityId: ENTITY_ID,
      obligation: 'vat_return',
      period: '2026-12',
      dueDate: '2027-01-20',
      bucket: 'arbitrary',
    });
    expect(invalidBucket.scalars.bucket).toBeNull();

    const spec = FLOW_TRIGGER_SPECS['finance.tax_deadline.approaching'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('taxDeadline.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) =>
        /amount|taxCode|password|captcha|secret|receipt|fileName|email|party/i.test(k),
      ),
    ).toBe(false);
  });

  it('registers zero-setup tax_deadline_readiness_check template with AI-off fallback and zero auto-filing', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('tax_deadline_readiness_check');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.tax_deadline.approaching');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+Ly/i);
    expect(copy).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(typeof steps[0]?.config.fallbackText).toBe('string');
    expect(String(steps[0]?.config.fallbackText)).toContain('obligationLabel');
    expect(String(steps[0]?.config.fallbackText)).toContain('bucketLabel');
    expect(String(steps[0]?.config.fallbackText)).toContain('readinessLabel');
    expect(String(steps[1]?.config.description)).toContain('ADR-0036 O3');
    expect(String(steps[1]?.config.description)).toContain('#8257');
    expect(steps.some((s) => /^finance\.(voucher|einvoice|period|vat|tax)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 41-5 voucher_recorded_high_value_review template and decimal safety (#14020)', () => {
  const VOUCHER_ID = '00000000-0000-4000-8000-000000000501';
  const JOURNAL_ID = '00000000-0000-4000-8000-000000000502';

  it('registers zero-AI voucher_recorded_high_value_review with decimal string threshold and link-only notice', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('voucher_recorded_high_value_review');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('event');
    expect(tpl!.triggerEvent).toBe('finance.voucher.recorded');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+Ly/i);
    expect(copy).not.toMatch(/Ask\s+Ly/i);

    const allowlist = FLOW_TRIGGER_SPECS['finance.voucher.recorded'].fields;
    expect(allowlist['voucher.amount']).toEqual({ kind: 'decimal' });
    expect(validateConditionFields(tpl!.conditions, allowlist)).toBeNull();
    expect(tpl!.conditions).toEqual({
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'voucher.amount', op: 'gte', value: '10000000' }],
    });

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(steps.some((s) => s.actionType.startsWith('finance.'))).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('voucher.');
    expect(String(steps[0]?.config.description)).not.toContain('voucher.amount');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });

  it('compares voucher.amount strictly as exact decimal strings (never JS floats)', () => {
    const allowlist = FLOW_TRIGGER_SPECS['finance.voucher.recorded'].fields;
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('voucher_recorded_high_value_review')!;
    const evalAmt = (amount: unknown) =>
      evaluateFlowConditions(tpl.conditions, new Map<string, unknown>([['voucher.amount', amount]]), allowlist);

    expect(evalAmt('9999999.9999')).toBe(false);
    expect(evalAmt('10000000')).toBe(true);
    expect(evalAmt('10000000.0000')).toBe(true);
    expect(evalAmt('10000000.0001')).toBe(true);
    // Rejects JS number literals for decimal fields.
    expect(evalAmt(10000000)).toBe(false);
    expect(
      validateConditionFields(
        { combinator: 'and', rules: [{ kind: 'rule', field: 'voucher.amount', op: 'gte', value: 10000000 }] },
        allowlist,
      ),
    ).toContain('decimal string');

    // Beyond Number.MAX_SAFE_INTEGER: JS Number loses precision (9007199254740993 === 9007199254740992).
    const bigGt = {
      combinator: 'and' as const,
      rules: [{ kind: 'rule' as const, field: 'voucher.amount', op: 'gt' as const, value: '9007199254740992' }],
    };
    expect(validateConditionFields(bigGt, allowlist)).toBeNull();
    expect(evaluateFlowConditions(bigGt, new Map([['voucher.amount', '9007199254740993']]), allowlist)).toBe(true);
    expect(evaluateFlowConditions(bigGt, new Map([['voucher.amount', '9007199254740992']]), allowlist)).toBe(false);
    expect(evaluateFlowConditions(bigGt, new Map([['voucher.amount', '9007199254740992.0001']]), allowlist)).toBe(true);
  });

  it('strips spoofed voucher content fields during normalizeTriggerEvent', () => {
    const res = normalizeTriggerEvent('finance.voucher.recorded', {
      voucherId: VOUCHER_ID,
      journalEntryId: JOURNAL_ID,
      type: 'cash_payment',
      amount: '999999999',
      description: 'Sensitive vendor payout',
      personName: 'Nguyen Van A',
      partyId: '00000000-0000-4000-8000-000000000599',
      cashAccount: '1111',
    });
    expect(res).toEqual({
      eventType: 'finance.voucher.recorded',
      recordId: VOUCHER_ID,
      ids: { voucherId: VOUCHER_ID, journalEntryId: JOURNAL_ID },
      scalars: { type: 'cash_payment' },
    });
  });
});

describe('Wave 42-4 finance.payable.overdue trigger & starter template (#14047)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000424';

  it('formats aging buckets cleanly without em dashes', () => {
    expect([...PAYABLE_OVERDUE_BUCKET_KEYS]).toEqual([
      'overdue_1_30',
      'overdue_31_60',
      'overdue_61_90',
      'overdue_over_90',
    ]);
    expect(formatPayableOverdueBucketLabel('overdue_1_30', 'vi')).toBe('quá hạn 1-30 ngày');
    expect(formatPayableOverdueBucketLabel('overdue_31_60', 'vi')).toBe('quá hạn 31-60 ngày');
    expect(formatPayableOverdueBucketLabel('overdue_61_90', 'en')).toBe('61-90 days overdue');
    expect(formatPayableOverdueBucketLabel('overdue_over_90', 'en')).toBe('over 90 days overdue');
  });

  it('normalizes finance.payable.overdue without trusting caller amounts, supplier names, or bank accounts', () => {
    const res = normalizeTriggerEvent('finance.payable.overdue', {
      legal_entity_id: ENTITY_ID,
      bucket: 'overdue_31_60',
      supplierName: 'Secret Supplier Co Ltd',
      bankAccountNumber: '987654321012345',
      bucketAmountDue: '999999999',
      totalOverdueAmount: '999999999',
      taxCode: '0109998887',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ bucket: 'overdue_31_60' });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('Secret Supplier');
    expect(serialized).not.toContain('987654321012345');
    expect(serialized).not.toContain('999999999');
    expect(serialized).not.toContain('0109998887');

    const invalidBucket = normalizeTriggerEvent('finance.payable.overdue', {
      legalEntityId: ENTITY_ID,
      bucket: 'arbitrary',
    });
    expect(invalidBucket.scalars.bucket).toBeNull();

    const spec = FLOW_TRIGGER_SPECS['finance.payable.overdue'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('payableOverdue.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /bank|iban|swift|party|supplierName|taxCode|account/i.test(k)),
    ).toBe(false);
  });

  it('registers zero-setup payable_overdue_review template with AI-off fallback and zero auto-payment', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('payable_overdue_review');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.payable.overdue');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+Ly/i);
    expect(copy).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    // Omit static fallbackText so the built-in flowPayableOverdueFallbackSummary surfaces
    // estimatedDueDates and truncated warnings in both dispatch and worker preflight paths.
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('payableOverdue.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động tạo lệnh chi');
    expect(steps.some((s) => /^finance\.(supplier_payment|voucher|disbursement|payment)/i.test(s.actionType))).toBe(
      false,
    );
  });
});

describe('Wave 42-2 esign_post_seal_handoff_task template (#14045)', () => {
  const ASSIGNEE_POS_ID = '00000000-0000-4000-8000-000000000601';

  it('registers zero-AI R1 esign_post_seal_handoff_task with non-deposit and non-confidential conditions', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('esign_post_seal_handoff_task');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('event');
    expect(tpl!.triggerEvent).toBe('sign.envelope.completed');
    expect(tpl!.category).toBe('sales_contracts');
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/(?:^|[^\p{L}])Hỏi\s+\p{L}+/iu);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const allowlist = FLOW_TRIGGER_SPECS['sign.envelope.completed'].fields;
    expect(validateConditionFields(tpl!.conditions, allowlist)).toBeNull();
    expect(tpl!.conditions).toEqual({
      combinator: 'and',
      rules: [
        { kind: 'rule', field: 'envelope.hasDeposit', op: 'eq', value: false },
        { kind: 'rule', field: 'envelope.confidential', op: 'eq', value: false },
      ],
    });

    const defaultSteps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(defaultSteps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(defaultSteps.some((s) => s.kind === 'ai')).toBe(false);
    expect(defaultSteps.some((s) => s.actionType.startsWith('finance.'))).toBe(false);
    expect(defaultSteps.some((s) => s.actionType.startsWith('email.'))).toBe(false);
    expect(defaultSteps[0]?.config.assigneePositionId).toBeUndefined();
    expect(defaultSteps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });

    const assignedSteps = tpl!.buildSteps({
      builtinKey: 'generic',
      assigneePositionId: ASSIGNEE_POS_ID,
    });
    expect(assignedSteps[0]?.config.assigneePositionId).toBe(ASSIGNEE_POS_ID);
  });

  it('matches only when envelope.hasDeposit is false AND envelope.confidential is false', () => {
    const allowlist = FLOW_TRIGGER_SPECS['sign.envelope.completed'].fields;
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('esign_post_seal_handoff_task')!;
    const evalEnv = (entries: Array<[string, unknown]>) =>
      evaluateFlowConditions(tpl.conditions, new Map<string, unknown>(entries), allowlist);

    expect(
      evalEnv([
        ['envelope.hasDeposit', false],
        ['envelope.confidential', false],
      ]),
    ).toBe(true);
    expect(
      evalEnv([
        ['envelope.hasDeposit', true],
        ['envelope.confidential', false],
      ]),
    ).toBe(false);
    expect(
      evalEnv([
        ['envelope.hasDeposit', false],
        ['envelope.confidential', true],
      ]),
    ).toBe(false);
    expect(
      evalEnv([
        ['envelope.hasDeposit', true],
        ['envelope.confidential', true],
      ]),
    ).toBe(false);
    // Fail-closed when flags are missing.
    expect(evalEnv([['envelope.hasDeposit', false]])).toBe(false);
    expect(evalEnv([['envelope.confidential', false]])).toBe(false);
    expect(evalEnv([])).toBe(false);
  });
});

describe('Wave 42-5 PDPL-safe hr.journey.overdue trigger and template (#14048)', () => {
  const ITEM_ID = '00000000-0000-4000-8000-000000000601';
  const ENTITY_ID = '00000000-0000-4000-8000-000000000602';
  const EMP_ID = '00000000-0000-4000-8000-000000000603';

  it('marks hr.journey.overdue confidential with strictly non-PII filter fields', () => {
    const spec = FLOW_TRIGGER_SPECS['hr.journey.overdue'];
    expect(spec.module).toBe('hr');
    expect(spec.confidential).toBe(true);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'journey.bucket',
      'journey.daysOverdue',
      'journey.journeyItemId',
      'journey.journeyKind',
      'journey.legalEntityId',
      'journey.milestone',
      'journey.ownerRole',
    ]);
  });

  it('normalizes hr.journey.overdue (camelCase & snake_case) while stripping titles, descriptions, employeeId, and PII', () => {
    const res = normalizeTriggerEvent('hr.journey.overdue', {
      journey_item_id: ITEM_ID,
      legal_entity_id: ENTITY_ID,
      journey_kind: 'onboarding',
      milestone: 'day_30',
      owner_role: 'it',
      due_on: '2026-12-20',
      days_overdue: 10,
      bucket: 'd7',
      employeeId: EMP_ID,
      title: 'Secret Laptop Provisioning',
      description: 'Sensitive employee note',
      displayName: 'Nguyen Van Secret',
      baseWage: '50000000',
    });
    expect(res).toEqual({
      eventType: 'hr.journey.overdue',
      recordId: ITEM_ID,
      ids: { journeyItemId: ITEM_ID, legalEntityId: ENTITY_ID },
      scalars: {
        journeyKind: 'onboarding',
        milestone: 'day_30',
        ownerRole: 'it',
        dueOn: '2026-12-20',
        daysOverdue: 10,
        bucket: 'd7',
      },
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(EMP_ID);
    expect(serialized).not.toContain('Secret Laptop Provisioning');
    expect(serialized).not.toContain('Sensitive employee note');
    expect(serialized).not.toContain('Nguyen Van Secret');
    expect(serialized).not.toContain('50000000');

    // Rejects unknown bucket values.
    const invalidBucket = normalizeTriggerEvent('hr.journey.overdue', {
      journeyItemId: ITEM_ID,
      legalEntityId: ENTITY_ID,
      bucket: 'd99',
    });
    expect(invalidBucket.scalars.bucket).toBeNull();
  });

  it('registers hr_journey_overdue_followup with hasAiStep=false, static content-free task, link-only notice, and zero Ask Ly copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('hr_journey_overdue_followup');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('operations_hr');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('hr.journey.overdue');
    expect(tpl!.requiredModules).toEqual(['hr']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/Hỏi\s+Ly/i);
    expect(copy).not.toMatch(/Ask\s+Ly/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('{{');
    expect(String(steps[0]?.config.description)).not.toContain('{{');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });
});

describe('Wave 43-1 kernel.proposal.original_flagged trigger and template (#14060)', () => {
  const PROPOSAL_ID = '00000000-0000-4000-8000-000000000701';
  const FILE_ID = '00000000-0000-4000-8000-000000000702';

  it('declares finance module, non-confidential closed flags only, and zero XML/amount fields', () => {
    const spec = FLOW_TRIGGER_SPECS['kernel.proposal.original_flagged'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'original.differs',
      'original.fileId',
      'original.legalEntityId',
      'original.needsReview',
      'original.proposalId',
      'original.signature',
    ]);
  });

  it('normalizes kernel.proposal.original_flagged (camelCase & snake_case) while dropping raw XML, filenames, amounts, and tax codes', () => {
    const camel = normalizeTriggerEvent('kernel.proposal.original_flagged', {
      proposalId: PROPOSAL_ID,
      fileId: FILE_ID,
      differs: true,
      signature: 'unverified',
      rawXml: '<HDon><TgTTTBSo>999999999</TgTTTBSo></HDon>',
      filename: 'secret-invoice.xml',
      total: '999999999',
      taxCode: '0109998887',
      vendorName: 'Secret Vendor Co',
    });
    expect(camel).toEqual({
      eventType: 'kernel.proposal.original_flagged',
      recordId: PROPOSAL_ID,
      ids: { proposalId: PROPOSAL_ID, fileId: FILE_ID },
      scalars: { differs: true, signature: 'unverified' },
    });
    const serialized = JSON.stringify(camel);
    expect(serialized).not.toContain('HDon');
    expect(serialized).not.toContain('secret-invoice.xml');
    expect(serialized).not.toContain('999999999');
    expect(serialized).not.toContain('0109998887');
    expect(serialized).not.toContain('Secret Vendor Co');

    const snake = normalizeTriggerEvent('kernel.proposal.original_flagged', {
      proposal_id: PROPOSAL_ID,
      file_id: FILE_ID,
      differs: false,
      signature: 'none',
    });
    expect(snake).toEqual({
      eventType: 'kernel.proposal.original_flagged',
      recordId: PROPOSAL_ID,
      ids: { proposalId: PROPOSAL_ID, fileId: FILE_ID },
      scalars: { differs: false, signature: 'none' },
    });

    const invalidSig = normalizeTriggerEvent('kernel.proposal.original_flagged', {
      proposalId: PROPOSAL_ID,
      fileId: FILE_ID,
      differs: true,
      signature: 'verified',
    });
    expect(invalidSig.scalars.signature).toBeNull();
  });

  it('registers original_invoice_mismatch_recovery with AI summary fallback, R1 task, link-only notice, zero em dashes, and zero Ask copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('original_invoice_mismatch_recovery');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('event');
    expect(tpl!.triggerEvent).toBe('kernel.proposal.original_flagged');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(copy).not.toContain('\u2014');
    expect(copy).not.toMatch(/\bHỏi\s+\w+/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });
});

describe('Wave 43-4 finance.bank.balance_mismatch trigger & starter template (#14063)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000434';

  it('buckets absolute drift with currency-aware exact decimal boundaries and formats labels without em dashes', () => {
    expect([...BANK_BALANCE_DRIFT_BUCKET_KEYS]).toEqual([
      'minor',
      'moderate',
      'major',
      'critical',
    ]);
    expect(bankBalanceDriftBucket('999999.99', 'VND')).toBe('minor');
    expect(bankBalanceDriftBucket('-999999.99', 'VND')).toBe('minor');
    expect(bankBalanceDriftBucket('1000000', 'VND')).toBe('moderate');
    expect(bankBalanceDriftBucket('-9999999.99', 'VND')).toBe('moderate');
    expect(bankBalanceDriftBucket('10000000', 'VND')).toBe('major');
    expect(bankBalanceDriftBucket('100000000', 'VND')).toBe('critical');
    expect(bankBalanceDriftBucket('-150000000.50', 'VND')).toBe('critical');

    // Non-VND books use smaller currency-appropriate thresholds.
    expect(bankBalanceDriftBucket('99.99', 'USD')).toBe('minor');
    expect(bankBalanceDriftBucket('100', 'USD')).toBe('moderate');
    expect(bankBalanceDriftBucket('1000', 'USD')).toBe('major');
    expect(bankBalanceDriftBucket('10000', 'USD')).toBe('critical');

    for (const bucket of BANK_BALANCE_DRIFT_BUCKET_KEYS) {
      expect(formatBankBalanceDriftBucketLabel(bucket, 'vi', 'VND')).toContain('VND');
      expect(formatBankBalanceDriftBucketLabel(bucket, 'en', 'VND')).toContain('VND');
      expect(formatBankBalanceDriftBucketLabel(bucket, 'vi', 'USD')).toContain('USD');
      expect(formatBankBalanceDriftBucketLabel(bucket, 'en', 'USD')).toContain('USD');
      expect(formatBankBalanceDriftBucketLabel(bucket, 'vi', 'VND')).not.toMatch(/[\u2013\u2014]/);
      expect(formatBankBalanceDriftBucketLabel(bucket, 'en', 'USD')).not.toMatch(/[\u2013\u2014]/);
    }
    for (const cause of ['manual_voucher', 'duplicate_import', 'missing_statement_page', 'unknown']) {
      expect(formatBankBalanceLikelyCauseLabel(cause, 'vi')).not.toMatch(/[\u2013\u2014]/);
      expect(formatBankBalanceLikelyCauseLabel(cause, 'en')).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('normalizes finance.bank.balance_mismatch without trusting caller balances, causes, or bank numbers', () => {
    const res = normalizeTriggerEvent('finance.bank.balance_mismatch', {
      legal_entity_id: ENTITY_ID,
      accountCode: '1121.VCB',
      statementDate: '2026-12-30',
      driftBucket: 'moderate',
      statementBalance: '999999999',
      ledgerBalance: '111111111',
      difference: '888888888',
      likelyCause: 'manual_voucher',
      manualVoucherCount: 99,
      bankAccountNumber: '987654321012345',
      partyName: 'Secret Counterparty',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({
      accountCode: '1121.VCB',
      statementDate: '2026-12-30',
      driftBucket: 'moderate',
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('999999999');
    expect(serialized).not.toContain('888888888');
    expect(serialized).not.toContain('987654321012345');
    expect(serialized).not.toContain('Secret Counterparty');

    const invalid = normalizeTriggerEvent('finance.bank.balance_mismatch', {
      legalEntityId: ENTITY_ID,
      statementDate: '30-12-2026',
      driftBucket: 'arbitrary',
      accountCode: '   ',
    });
    expect(invalid.scalars).toEqual({
      accountCode: null,
      statementDate: null,
      driftBucket: null,
    });

    const spec = FLOW_TRIGGER_SPECS['finance.bank.balance_mismatch'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('bankMismatch.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /iban|swift|party|supplierName|taxCode|accountNumber/i.test(k)),
    ).toBe(false);
  });

  it('registers zero-setup bank_balance_mismatch_review template with AI-off fallback and zero ledger writes', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('bank_balance_mismatch_review');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.bank.balance_mismatch');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('bankMismatch.accountCode');
    expect(String(steps[1]?.config.title)).toContain('bankMismatch.driftBucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động');
    expect(steps.some((s) => /^finance\.(voucher|journal|reverse|bank)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 44-5 finance.stock.low trigger & starter template (#14168)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000445';
  const ITEM_ID = '00000000-0000-4000-8000-000000000446';

  it('buckets low-stock cover days using exact decimal onHand and formats VI/EN labels without em dashes', () => {
    expect([...STOCK_LOW_BUCKET_KEYS]).toEqual([
      'out_of_stock',
      'critical',
      'low',
      'warning',
    ]);
    expect(stockLowBucket(0, '0')).toBe('out_of_stock');
    expect(stockLowBucket(2, '-1.5')).toBe('out_of_stock');
    expect(stockLowBucket(0, '0.5')).toBe('critical');
    expect(stockLowBucket(1, '1')).toBe('critical');
    expect(stockLowBucket(3, '3')).toBe('critical');
    expect(stockLowBucket(4, '4')).toBe('low');
    expect(stockLowBucket(7, '7')).toBe('low');
    expect(stockLowBucket(8, '8')).toBe('warning');

    for (const bucket of STOCK_LOW_BUCKET_KEYS) {
      expect(formatStockLowBucketLabel(bucket, 'vi').length).toBeGreaterThan(0);
      expect(formatStockLowBucketLabel(bucket, 'en').length).toBeGreaterThan(0);
      expect(formatStockLowBucketLabel(bucket, 'vi')).not.toMatch(/[\u2013\u2014]/);
      expect(formatStockLowBucketLabel(bucket, 'en')).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('normalizes finance.stock.low without trusting caller item names, codes, quantities, or suppliers', () => {
    const res = normalizeTriggerEvent('finance.stock.low', {
      legal_entity_id: ENTITY_ID,
      item_id: ITEM_ID,
      asOfDate: '2027-01-01',
      bucket: 'critical',
      itemCode: 'SPOOF-SKU',
      itemName: 'Injected item name',
      onHand: '9999',
      dailyOut: '500',
      suggestedQuantity: '1000',
      supplierName: 'Secret Supplier Co',
      supplierEmail: 'supplier@secret.example',
    });
    expect(res.recordId).toBe(ITEM_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID, itemId: ITEM_ID });
    expect(res.scalars).toEqual({ asOfDate: '2027-01-01', bucket: 'critical' });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('SPOOF-SKU');
    expect(serialized).not.toContain('Injected item name');
    expect(serialized).not.toContain('9999');
    expect(serialized).not.toContain('Secret Supplier Co');
    expect(serialized).not.toContain('supplier@secret.example');

    const invalid = normalizeTriggerEvent('finance.stock.low', {
      legalEntityId: ENTITY_ID,
      itemId: 'not-a-uuid',
      asOfDate: '01-01-2027',
      bucket: 'arbitrary',
    });
    expect(invalid.recordId).toBe(ENTITY_ID);
    expect(invalid.ids).toEqual({ legalEntityId: ENTITY_ID, itemId: null });
    expect(invalid.scalars).toEqual({ asOfDate: null, bucket: null });

    const spec = FLOW_TRIGGER_SPECS['finance.stock.low'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('stockLow.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /supplier|email|party|price|cost|taxCode/i.test(k)),
    ).toBe(false);
  });

  it('registers zero-setup stock_low_reorder_review template with AI-off fallback and zero auto-PO/sends', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('stock_low_reorder_review');
    expect(tpl).toBeDefined();
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.stock.low');
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('stockLow.itemCode');
    expect(String(steps[1]?.config.title)).toContain('stockLow.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự tạo đơn đặt hàng');
    expect(steps.some((s) => /^(finance\.|crm\.|email\.|zalo\.)/i.test(s.actionType))).toBe(false);
    expect(getDefaultFlowTriggerConfig('finance.stock.low')).toEqual({});
    expect(validateFlowTriggerConfig('finance.stock.low', {})).toBeNull();
    expect(validateFlowTriggerConfig('finance.stock.low', { leadDays: 20 })).toBeNull();
  });
});

describe('Wave 43-5 PDPL-safe hr.overtime.cap_warning trigger and template (#14064)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000701';
  const EMP_ID = '00000000-0000-4000-8000-000000000702';

  it('marks hr.overtime.cap_warning confidential with strictly non-PII aggregate fields', () => {
    const spec = FLOW_TRIGGER_SPECS['hr.overtime.cap_warning'];
    expect(spec.module).toBe('hr');
    expect(spec.confidential).toBe(true);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'overtime.annualCapHours',
      'overtime.bucket',
      'overtime.legalEntityId',
      'overtime.nearAnnualCount',
      'overtime.nearMonthlyCount',
      'overtime.overAnnualCount',
      'overtime.overDaily12hCount',
      'overtime.overMonthlyCount',
      'overtime.periodMonth',
    ]);
  });

  it('normalizes hr.overtime.cap_warning (snake_case) while stripping employeeId, names, CCCD, salary, and OT rows', () => {
    const res = normalizeTriggerEvent('hr.overtime.cap_warning', {
      legal_entity_id: ENTITY_ID,
      period_month: '2026-12',
      annual_cap_hours: 200,
      near_monthly_count: 2,
      over_monthly_count: 1,
      near_annual_count: 0,
      over_annual_count: 0,
      over_daily_12h_count: 1,
      bucket: 'over',
      employeeId: EMP_ID,
      displayName: 'Nguyen Van Secret',
      reason: 'Confidential shift note',
      nationalId: 'REDACTED-NAT-ID',
      baseWage: '45000000',
    });
    expect(res).toEqual({
      eventType: 'hr.overtime.cap_warning',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: {
        periodMonth: '2026-12',
        annualCapHours: 200,
        nearMonthlyCount: 2,
        overMonthlyCount: 1,
        nearAnnualCount: 0,
        overAnnualCount: 0,
        overDaily12hCount: 1,
        bucket: 'over',
      },
    });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(EMP_ID);
    expect(serialized).not.toContain('Nguyen Van Secret');
    expect(serialized).not.toContain('Confidential shift note');
    expect(serialized).not.toContain('REDACTED-NAT-ID');
    expect(serialized).not.toContain('45000000');

    const invalid = normalizeTriggerEvent('hr.overtime.cap_warning', {
      legalEntityId: ENTITY_ID,
      periodMonth: '2026-13',
      annualCapHours: 500,
      bucket: 'critical',
    });
    expect(invalid.scalars.periodMonth).toBeNull();
    expect(invalid.scalars.annualCapHours).toBeNull();
    expect(invalid.scalars.bucket).toBeNull();
  });

  it('registers hr_overtime_cap_warning_review with hasAiStep=false, static content-free task, link-only notice, and zero Ask coworker copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('hr_overtime_cap_warning_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('operations_hr');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('hr.overtime.cap_warning');
    expect(tpl!.requiredModules).toEqual(['hr']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/\bHỏi\s+\w+/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('{{');
    expect(String(steps[0]?.config.description)).not.toContain('{{');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });
});

describe('Wave 44-1 finance.advance.overdue trigger & starter template (#14164)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000801';
  const EMP_ID = '00000000-0000-4000-8000-000000000802';

  it('buckets daysOpen > 30 into 31_60, 61_90, and over_90 with VI/EN labels', () => {
    expect([...ADVANCE_OVERDUE_BUCKET_KEYS]).toEqual(['31_60', '61_90', 'over_90']);
    expect(advanceOverdueBucket(0)).toBeNull();
    expect(advanceOverdueBucket(30)).toBeNull();
    expect(advanceOverdueBucket(31)).toBe('31_60');
    expect(advanceOverdueBucket(60)).toBe('31_60');
    expect(advanceOverdueBucket(61)).toBe('61_90');
    expect(advanceOverdueBucket(90)).toBe('61_90');
    expect(advanceOverdueBucket(91)).toBe('over_90');
    expect(advanceOverdueBucket(Number.NaN)).toBeNull();

    expect(formatAdvanceOverdueBucketLabel('31_60', 'vi')).toBe('đã mở 31-60 ngày');
    expect(formatAdvanceOverdueBucketLabel('61_90', 'vi')).toBe('đã mở 61-90 ngày');
    expect(formatAdvanceOverdueBucketLabel('over_90', 'vi')).toBe('đã mở trên 90 ngày');
    expect(formatAdvanceOverdueBucketLabel('31_60', 'en')).toBe('open 31-60 days');
    expect(formatAdvanceOverdueBucketLabel('61_90', 'en')).toBe('open 61-90 days');
    expect(formatAdvanceOverdueBucketLabel('over_90', 'en')).toBe('open over 90 days');
  });

  it('normalizes finance.advance.overdue without trusting caller amounts, employee names, or party UUIDs', () => {
    const res = normalizeTriggerEvent('finance.advance.overdue', {
      legalEntityId: ENTITY_ID,
      bucket: '61_90',
      bucketBalance: '999999999',
      totalOverdueBalance: '888888888',
      partyId: EMP_ID,
      employeeName: 'Secret Employee Alpha',
      oldestDate: '2026-01-01',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ bucket: '61_90' });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('999999999');
    expect(serialized).not.toContain('888888888');
    expect(serialized).not.toContain(EMP_ID);
    expect(serialized).not.toContain('Secret Employee');
    expect(serialized).not.toContain('2026-01-01');

    const invalid = normalizeTriggerEvent('finance.advance.overdue', {
      legalEntityId: ENTITY_ID,
      bucket: '1_30',
    });
    expect(invalid.scalars).toEqual({ bucket: null });

    const spec = FLOW_TRIGGER_SPECS['finance.advance.overdue'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('advanceOverdue.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /party|employee|personName|oldestDate|bankAccount|iban/i.test(k)),
    ).toBe(false);
  });

  it('registers zero-setup advance_overdue_review template with AI-off fallback and zero payroll/ledger writes', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('advance_overdue_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.advance.overdue');
    expect(tpl!.triggerConfig).toEqual({ minOverdueDays: 31 });
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('advanceOverdue.accountCode');
    expect(String(steps[1]?.config.title)).toContain('advanceOverdue.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động khấu trừ lương');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(steps.some((s) => /^(finance|hr)\.(voucher|journal|reverse|payroll|advance)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 45-1 finance.fx.revaluation_due trigger & starter template (#14188)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000901';
  const PARTY_ID = '00000000-0000-4000-8000-000000000902';
  const DOC_ID = '00000000-0000-4000-8000-000000000903';

  it('defines TT133/TT99/international FX revaluation destination labels in VI/EN without dashes', () => {
    expect([...FX_REVALUATION_DESTINATIONS]).toEqual([
      'tt133_413_net',
      'tt99_direct',
      'intl_direct',
    ]);
    for (const dest of FX_REVALUATION_DESTINATIONS) {
      const vi = formatFxRevaluationDestinationLabel(dest, 'vi');
      const en = formatFxRevaluationDestinationLabel(dest, 'en');
      expect(vi.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(vi).not.toMatch(/[\u2013\u2014]/);
      expect(en).not.toMatch(/[\u2013\u2014]/);
    }
    expect(formatFxRevaluationDestinationLabel('tt133_413_net', 'vi')).toContain('413');
    expect(formatFxRevaluationDestinationLabel('tt99_direct', 'vi')).toContain('515/635');
    expect(formatFxRevaluationDestinationLabel('intl_direct', 'en')).toContain('7050/7150');
  });

  it('normalizes finance.fx.revaluation_due without trusting caller amounts, rates, party names, or invoice details', () => {
    const res = normalizeTriggerEvent('finance.fx.revaluation_due', {
      legalEntityId: ENTITY_ID,
      currency: 'usd',
      period: '2026-12',
      arForeignTotal: '999999',
      apBookTotal: '888888888',
      exposureBookTotal: '777777777',
      rate: '25500',
      partyId: PARTY_ID,
      partyName: 'Secret Foreign Partner Ltd',
      documentId: DOC_ID,
      invoiceNumber: 'INV-FX-999',
      itemCount: 42,
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ currency: 'USD', period: '2026-12' });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '999999',
      '888888888',
      '777777777',
      '25500',
      PARTY_ID,
      'Secret Foreign Partner',
      DOC_ID,
      'INV-FX-999',
      '42',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('finance.fx.revaluation_due', {
      legalEntityId: ENTITY_ID,
      currency: 'US1',
      period: '2026-13',
    });
    expect(invalid.scalars).toEqual({ currency: null, period: null });

    const spec = FLOW_TRIGGER_SPECS['finance.fx.revaluation_due'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('fxReval.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /party|document|invoice|bankAccount|iban/i.test(k)),
    ).toBe(false);
    expect(Object.keys(spec.fields)).not.toContain('fxReval.label');
  });

  it('gates finance.fx.revaluation_due on period-end lead and grace windows (fixed dates)', () => {
    expect(evaluateMonthEndWindow('2026-12-15', { leadDays: 5, graceDaysAfter: 5 })).toEqual([]);
    const lead = evaluateMonthEndWindow('2026-12-28', { leadDays: 5, graceDaysAfter: 5 });
    expect(lead).toHaveLength(1);
    expect(lead[0]?.period).toBe('2026-12');
    expect(lead[0]?.monthEndDate).toBe('2026-12-31');

    const grace = evaluateMonthEndWindow('2027-01-02', { leadDays: 5, graceDaysAfter: 5 });
    expect(grace).toHaveLength(1);
    expect(grace[0]?.period).toBe('2026-12');
    expect(grace[0]?.monthEndDate).toBe('2026-12-31');
  });

  it('registers zero-setup fx_revaluation_review template with AI-off fallback and zero auto-posting', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('fx_revaluation_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.fx.revaluation_due');
    expect(tpl!.triggerConfig).toEqual({ leadDays: 5, graceDaysAfter: 5 });
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('fxReval.currency');
    expect(String(steps[1]?.config.title)).toContain('fxReval.period');
    expect(String(steps[1]?.config.description)).toContain('không tự động ghi sổ');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(steps.some((s) => /^(finance)\.(voucher|journal|reverse|fx)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 45-4 PDPL-safe hr.shift.staffing_gap trigger and template (#14191)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000901';
  const EMP_ID = '00000000-0000-4000-8000-000000000902';

  it('marks hr.shift.staffing_gap confidential with strictly non-PII aggregate fields', () => {
    const spec = FLOW_TRIGGER_SPECS['hr.shift.staffing_gap'];
    expect(spec.module).toBe('hr');
    expect(spec.confidential).toBe(true);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'staffingGap.bucket',
      'staffingGap.criticalCount',
      'staffingGap.dateFrom',
      'staffingGap.dateTo',
      'staffingGap.legalEntityId',
      'staffingGap.totalGaps',
      'staffingGap.warnCount',
    ]);
  });

  it('normalizes hr.shift.staffing_gap (snake_case) while stripping candidate names, employee IDs, and branch names', () => {
    const res = normalizeTriggerEvent('hr.shift.staffing_gap', {
      legal_entity_id: ENTITY_ID,
      date_from: '2026-12-28',
      date_to: '2027-01-03',
      critical_count: 2,
      warn_count: 3,
      total_gaps: 5,
      bucket: 'critical',
      employeeId: EMP_ID,
      displayName: 'Nguyen Van Secret',
      workLocationName: 'Chi nhanh Quan 1',
      departmentName: 'Bep nong',
      candidates: [{ employeeId: EMP_ID, displayName: 'Hidden Candidate' }],
    });
    expect(res).toEqual({
      eventType: 'hr.shift.staffing_gap',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: {
        dateFrom: '2026-12-28',
        dateTo: '2027-01-03',
        criticalCount: 2,
        warnCount: 3,
        totalGaps: 5,
        bucket: 'critical',
      },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [EMP_ID, 'Nguyen Van Secret', 'Chi nhanh Quan 1', 'Bep nong', 'Hidden Candidate']) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('hr.shift.staffing_gap', {
      legalEntityId: ENTITY_ID,
      dateFrom: '2026-12-99',
      dateTo: 'bad',
      bucket: 'over',
    });
    expect(invalid.scalars.dateFrom).toBeNull();
    expect(invalid.scalars.dateTo).toBeNull();
    expect(invalid.scalars.bucket).toBeNull();
  });

  it('registers shift_staffing_gap_review with hasAiStep=false, static content-free task, link-only notice, and zero Ask coworker copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('shift_staffing_gap_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('operations_hr');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('hr.shift.staffing_gap');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['hr']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/\bHỏi\s+\w+/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('{{');
    expect(String(steps[0]?.config.description)).not.toContain('{{');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
  });
});

describe('Wave 46-1 finance.depreciation.due trigger & starter template (#14244)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000951';
  const ASSET_ID = '00000000-0000-4000-8000-000000000952';
  const DOC_ID = '00000000-0000-4000-8000-000000000953';

  it('normalizes finance.depreciation.due without trusting caller amounts, counts, asset names, or supplier PII', () => {
    const res = normalizeTriggerEvent('finance.depreciation.due', {
      legalEntityId: ENTITY_ID,
      month: '2026-12',
      dueCount: 99,
      dueMonthlyCharge: '888888888',
      fixedDueMonthlyCharge: '555555555',
      prepaidDueMonthlyCharge: '333333333',
      closingNbv: '999999999',
      assetId: ASSET_ID,
      assetName: 'Secret MacBook Pro CEO',
      supplierName: 'Secret Vendor Co',
      sourceDocumentId: DOC_ID,
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ month: '2026-12' });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '888888888',
      '555555555',
      '333333333',
      '999999999',
      ASSET_ID,
      'Secret MacBook Pro',
      'Secret Vendor',
      DOC_ID,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('finance.depreciation.due', {
      legalEntityId: ENTITY_ID,
      month: '2026-13',
    });
    expect(invalid.scalars).toEqual({ month: null });

    const spec = FLOW_TRIGGER_SPECS['finance.depreciation.due'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('depreciation.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) => /assetName|assetId|supplier|party|document|vendor/i.test(k)),
    ).toBe(false);
  });

  it('registers zero-setup depreciation_due_review template with AI-off fallback, Vy-only rule, and zero auto-posting', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('depreciation_due_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.depreciation.due');
    expect(tpl!.triggerConfig).toEqual({ leadDays: 5, graceDaysAfter: 5 });
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('depreciation.month');
    expect(String(steps[1]?.config.description)).toContain('không tự động ghi sổ');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(steps.some((s) => /^(finance)\.(voucher|journal|reverse|fixed_asset|depreciation)/i.test(s.actionType))).toBe(false);
  });
});

describe('Wave 46-5 PDPL-safe hr.leave.carryover_expiring trigger and template (#14248)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000961';
  const EMP_ID = '00000000-0000-4000-8000-000000000962';

  it('marks hr.leave.carryover_expiring confidential with strictly non-PII aggregate fields', () => {
    const spec = FLOW_TRIGGER_SPECS['hr.leave.carryover_expiring'];
    expect(spec.module).toBe('hr');
    expect(spec.confidential).toBe(true);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'leaveCarryover.bucket',
      'leaveCarryover.earliestExpiryOn',
      'leaveCarryover.expiredUnprocessedCount',
      'leaveCarryover.expiringSoonCount',
      'leaveCarryover.legalEntityId',
      'leaveCarryover.toYear',
      'leaveCarryover.totalAtRiskCount',
    ]);
  });

  it('normalizes hr.leave.carryover_expiring (snake_case) while stripping employee PII, salaries, and raw day balances', () => {
    const res = normalizeTriggerEvent('hr.leave.carryover_expiring', {
      legal_entity_id: ENTITY_ID,
      to_year: 2027,
      expiring_soon_count: 3,
      expired_unprocessed_count: 1,
      total_at_risk_count: 4,
      earliest_expiry_on: '2027-03-31',
      bucket: 'overdue',
      employeeId: EMP_ID,
      displayName: 'Nguyen Van Secret',
      salary: '25000000',
      baseWage: '25000000',
      carriedDays: '5.00',
      unusedDays: '8.50',
      remainingCarriedDays: '3.00',
      payoutAmount: '4807692',
    });
    expect(res).toEqual({
      eventType: 'hr.leave.carryover_expiring',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: {
        toYear: 2027,
        expiringSoonCount: 3,
        expiredUnprocessedCount: 1,
        totalAtRiskCount: 4,
        earliestExpiryOn: '2027-03-31',
        bucket: 'overdue',
      },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [EMP_ID, 'Nguyen Van Secret', '25000000', '8.50', '4807692']) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('hr.leave.carryover_expiring', {
      legalEntityId: ENTITY_ID,
      toYear: 1999,
      earliestExpiryOn: '2027-02-30',
      bucket: 'critical',
    });
    expect(invalid.scalars.toYear).toBeNull();
    expect(invalid.scalars.earliestExpiryOn).toBeNull();
    expect(invalid.scalars.bucket).toBeNull();
  });

  it('registers leave_carryover_expiring_review with hasAiStep=false, static content-free task, link-only notice, and zero Ask coworker copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('leave_carryover_expiring_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('operations_hr');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('hr.leave.carryover_expiring');
    expect(tpl!.triggerConfig).toEqual({ horizonDays: 30 });
    expect(tpl!.requiredModules).toEqual(['hr']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/\bHỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('{{');
    expect(String(steps[0]?.config.description)).not.toContain('{{');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(copy).not.toMatch(/admin-only review task|chỉ cho quản trị viên/i);
  });
});

describe('Wave 47-1 finance.recurring_sales.due trigger & starter template (#14271)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000971';
  const SCHEDULE_ID = '00000000-0000-4000-8000-000000000972';
  const INVOICE_ID = '00000000-0000-4000-8000-000000000973';

  it('normalizes finance.recurring_sales.due without trusting caller amounts, counts, horizon overrides, customer names, invoice IDs, or line descriptions', () => {
    const res = normalizeTriggerEvent('finance.recurring_sales.due', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      horizonDays: 90,
      dueTodayCount: 99,
      dueWithinHorizonCount: 88,
      dueWithinHorizonTotal: '777777777',
      unissuedCount: 66,
      overdueCount: 55,
      scheduleId: SCHEDULE_ID,
      einvoiceDraftId: INVOICE_ID,
      buyerName: 'Secret VIP Customer Co',
      buyerTaxCode: '0319998887',
      buyerEmail: 'vip@example.com',
      lineDescription: 'Confidential Retainer Package',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ asOfDate: '2027-01-15', bucket: null });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '90',
      '99',
      '88',
      '777777777',
      '66',
      '55',
      SCHEDULE_ID,
      INVOICE_ID,
      'Secret VIP Customer Co',
      '0319998887',
      'vip@example.com',
      'Confidential Retainer Package',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('finance.recurring_sales.due', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-13-45',
      bucket: 'bogus_bucket',
    });
    expect(invalid.scalars).toEqual({ asOfDate: null, bucket: null });

    const validBucket = normalizeTriggerEvent('finance.recurring_sales.due', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      bucket: 'failed_runs',
    });
    expect(validBucket.scalars).toEqual({ asOfDate: '2027-01-15', bucket: 'failed_runs' });

    const spec = FLOW_TRIGGER_SPECS['finance.recurring_sales.due'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('recurringSales.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) =>
        /buyer|customer|party|invoiceId|scheduleId|line|description|taxCode|email|address/i.test(k),
      ),
    ).toBe(false);
  });

  it('registers zero-setup recurring_sales_due_review template with AI-off fallback, Vy-only rule, and zero auto-issue', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('recurring_sales_due_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.recurring_sales.due');
    expect(tpl!.triggerConfig).toEqual({ horizonDays: 14 });
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('recurringSales.period');
    expect(String(steps[1]?.config.description)).toContain('không tự động phát hành');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^(finance)\.(einvoice|recurring_sales|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);
  });
});

describe('Wave 47-2 finance.stock_lot.expiring_soon trigger & starter template (#14272)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000981';
  const LOT_ID = '00000000-0000-4000-8000-000000000982';
  const ITEM_ID = '00000000-0000-4000-8000-000000000983';

  it('normalizes finance.stock_lot.expiring_soon without trusting caller counts, warnDays, supplier names, lot codes, or internal UUIDs', () => {
    const res = normalizeTriggerEvent('finance.stock_lot.expiring_soon', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      warnDays: 99,
      expiredCount: 77,
      expiringCount: 88,
      totalFlaggedCount: 165,
      lotId: LOT_ID,
      itemId: ITEM_ID,
      lotCode: 'SECRET-LOT-2027A',
      itemCode: 'SERUM-VIP-01',
      itemName: 'Secret Clinic Serum',
      supplierName: 'Secret Pharma Supplier Ltd',
      amount: '999999999',
    });
    expect(res.recordId).toBe(ENTITY_ID);
    expect(res.ids).toEqual({ legalEntityId: ENTITY_ID });
    expect(res.scalars).toEqual({ asOfDate: '2027-01-15', bucket: null });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '77',
      '88',
      '165',
      LOT_ID,
      ITEM_ID,
      'SECRET-LOT-2027A',
      'SERUM-VIP-01',
      'Secret Clinic Serum',
      'Secret Pharma Supplier Ltd',
      '999999999',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.stock_lot.expiring_soon', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, bucket: null });

    const validBucket = normalizeTriggerEvent('finance.stock_lot.expiring_soon', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      bucket: 'expired',
    });
    expect(validBucket.scalars).toEqual({ asOfDate: '2027-01-15', bucket: 'expired' });

    const spec = FLOW_TRIGGER_SPECS['finance.stock_lot.expiring_soon'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('stockLot.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) =>
        /supplier|party|lotCode|lotId|itemCode|itemName|itemId|amount|totalAmount|totalValue|totalCost|cost|value|price/i.test(k),
      ),
    ).toBe(false);
  });

  it('registers zero-setup stock_lot_expiring_soon_review template with AI-off fallback, Vy-only rule, and zero auto-writeoff', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('stock_lot_expiring_soon_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.stock_lot.expiring_soon');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('stockLot.period');
    expect(String(steps[1]?.config.description)).toContain('không tự động xuất hủy');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(stock|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.stock_lot.expiring_soon')).toEqual({});
    expect(validateFlowTriggerConfig('finance.stock_lot.expiring_soon', {})).toBeNull();
    expect(validateFlowTriggerConfig('finance.stock_lot.expiring_soon', { warnDays: 45 })).toBeNull();
  });
});

describe('Wave 47-4 PDPL-safe hr.compliance_doc.expiring_soon trigger and template (#14274)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000991';
  const EMP_ID = '00000000-0000-4000-8000-000000000992';
  const FILE_ID = '00000000-0000-4000-8000-000000000993';

  it('marks hr.compliance_doc.expiring_soon confidential with strictly non-PII aggregate fields', () => {
    const spec = FLOW_TRIGGER_SPECS['hr.compliance_doc.expiring_soon'];
    expect(spec.module).toBe('hr');
    expect(spec.confidential).toBe(true);
    expect(Object.keys(spec.fields).sort()).toEqual([
      'complianceDoc.bucket',
      'complianceDoc.expiredCertCount',
      'complianceDoc.expiredDocCount',
      'complianceDoc.expiringCertCount',
      'complianceDoc.expiringDocCount',
      'complianceDoc.legalEntityId',
      'complianceDoc.missingMandatoryDocCount',
    ]);
  });

  it('normalizes hr.compliance_doc.expiring_soon (snake_case) while stripping employee PII, CCCDs, and file names', () => {
    const res = normalizeTriggerEvent('hr.compliance_doc.expiring_soon', {
      legal_entity_id: ENTITY_ID,
      expired_cert_count: 2,
      expiring_cert_count: 3,
      expired_doc_count: 1,
      expiring_doc_count: 4,
      missing_mandatory_doc_count: 5,
      bucket: 'expired',
      employeeId: EMP_ID,
      displayName: 'Nguyen Van Secret',
      cccd: '079090001234',
      certificateNo: 'CERT-SECRET-99',
      fileId: FILE_ID,
      fileName: 'cccd-front-secret.pdf',
      title: 'Work Permit Secret',
    });
    expect(res).toEqual({
      eventType: 'hr.compliance_doc.expiring_soon',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: {
        expiredCertCount: 2,
        expiringCertCount: 3,
        expiredDocCount: 1,
        expiringDocCount: 4,
        missingMandatoryDocCount: 5,
        bucket: 'expired',
      },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      EMP_ID,
      FILE_ID,
      'Nguyen Van Secret',
      '079090001234',
      'CERT-SECRET-99',
      'cccd-front-secret.pdf',
      'Work Permit Secret',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalid = normalizeTriggerEvent('hr.compliance_doc.expiring_soon', {
      legalEntityId: ENTITY_ID,
      bucket: 'critical',
    });
    expect(invalid.scalars.bucket).toBeNull();
  });

  it('registers compliance_doc_expiring_review with hasAiStep=false, static content-free task, link-only notice, and zero Ask coworker copy', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('compliance_doc_expiring_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('operations_hr');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('hr.compliance_doc.expiring_soon');
    expect(tpl!.triggerConfig).toEqual({ horizonDays: 30 });
    expect(tpl!.requiredModules).toEqual(['hr']);
    expect(tpl!.hasAiStep).toBe(false);

    const copy = `${tpl!.titleVi} ${tpl!.titleEn} ${tpl!.descriptionVi} ${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/\bHỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps.some((s) => s.kind === 'ai')).toBe(false);
    expect(String(steps[0]?.config.title)).not.toContain('{{');
    expect(String(steps[0]?.config.description)).not.toContain('{{');
    expect(steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });

    expect(getDefaultFlowTriggerConfig('hr.compliance_doc.expiring_soon')).toEqual({
      horizonDays: 30,
    });
    expect(validateFlowTriggerConfig('hr.compliance_doc.expiring_soon', { horizonDays: 60 })).toBeNull();
    expect(validateFlowTriggerConfig('hr.compliance_doc.expiring_soon', { horizonDays: 61 })).not.toBeNull();
  });
});

describe('Wave 48-1 finance.fct.unassessed_due trigger and template (#14297)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000481';
  const DOC_ID = '00000000-0000-4000-8000-000000000482';
  const PARTY_ID = '00000000-0000-4000-8000-000000000483';

  it('normalizes finance.fct.unassessed_due without trusting caller counts, amounts, supplier names, tax codes, invoice IDs, or free text', () => {
    const res = normalizeTriggerEvent('finance.fct.unassessed_due', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      unassessedCount: 77,
      unassessedTotalVnd: '999999999',
      draftCount: 12,
      postedCount: 8,
      totalTaxVnd: '55555555',
      documentId: DOC_ID,
      partyId: PARTY_ID,
      partyName: 'Secret Foreign Cloud Vendor Pte. Ltd.',
      partyTaxCode: '9999888877',
      invoiceNumber: 'INV-SECRET-2027',
      invoiceSeries: 'SG-01',
      freeText: 'Confidential SaaS renewal contract',
    });
    expect(res).toEqual({
      eventType: 'finance.fct.unassessed_due',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '77',
      '999999999',
      '55555555',
      DOC_ID,
      PARTY_ID,
      'Secret Foreign Cloud Vendor Pte. Ltd.',
      '9999888877',
      'INV-SECRET-2027',
      'SG-01',
      'Confidential SaaS renewal contract',
      'unassessedCount',
      'unassessedTotalVnd',
      'draftCount',
      'postedCount',
      'totalTaxVnd',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.fct.unassessed_due', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-13',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of ['unassessed', 'draft_assessments', 'missing_receipt'] as const) {
      const valid = normalizeTriggerEvent('finance.fct.unassessed_due', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2026-Q4',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({ asOfDate: '2027-01-15', period: '2026-Q4', bucket: validBucket });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.fct.unassessed_due'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('fct.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) =>
        /supplier|party|taxCode|invoice|document|freeText|note|description/i.test(k),
      ),
    ).toBe(false);
  });

  it('registers zero-setup fct_unassessed_due_review template with AI-off fallback, Vy-only rule, and zero auto-posting or auto-filing', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('fct_unassessed_due_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.fct.unassessed_due');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('fct.period');
    expect(String(steps[1]?.config.description)).toContain('33382');
    expect(String(steps[1]?.config.description)).toContain('không tự động hạch toán');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(fct|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.fct.unassessed_due')).toEqual({});
    expect(validateFlowTriggerConfig('finance.fct.unassessed_due', {})).toBeNull();
    expect(validateFlowTriggerConfig('finance.fct.unassessed_due', { unknownKey: 1 })).not.toBeNull();
  });
});

describe('Wave 48-2 finance.missing_invoices.detected trigger and template (#14298)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000488';
  const DOC_ID = '00000000-0000-4000-8000-000000000489';

  it('normalizes finance.missing_invoices.detected without trusting caller counts, amounts, seller names, tax codes, invoice numbers, or free text', () => {
    const res = normalizeTriggerEvent('finance.missing_invoices.detected', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      missingCount: 42,
      missingTotalVnd: '888888888',
      amountMismatchCount: 7,
      amountMismatchTotalVnd: '111111111',
      documentId: DOC_ID,
      sellerName: 'Secret Domestic Supplier Co., Ltd.',
      sellerTaxCode: '0109998887',
      invoiceNumber: '00001234',
      invoiceSeries: 'C26TAA',
      freeText: 'Confidential portal export note',
    });
    expect(res).toEqual({
      eventType: 'finance.missing_invoices.detected',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '42',
      '888888888',
      '111111111',
      DOC_ID,
      'Secret Domestic Supplier Co., Ltd.',
      '0109998887',
      '00001234',
      'C26TAA',
      'Confidential portal export note',
      'missingCount',
      'missingTotalVnd',
      'amountMismatchCount',
      'amountMismatchTotalVnd',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.missing_invoices.detected', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-13',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of ['missing', 'amount_mismatch', 'period_too_large'] as const) {
      const valid = normalizeTriggerEvent('finance.missing_invoices.detected', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2026-Q4',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({ asOfDate: '2027-01-15', period: '2026-Q4', bucket: validBucket });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.missing_invoices.detected'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('missingInvoices.'))).toBe(true);
    expect(
      Object.keys(spec.fields).some((k) =>
        /seller|supplier|party|taxCode|invoiceNumber|invoiceSeries|document|filename|freeText|note|description/i.test(
          k,
        ),
      ),
    ).toBe(false);
  });

  it('registers zero-setup missing_invoices_review template with AI-off fallback, Vy-only rule, and zero auto-email or auto-posting', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('missing_invoices_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.missing_invoices.detected');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('missingInvoices.period');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi email');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(missing_invoices\.request|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.missing_invoices.detected')).toEqual({});
    expect(validateFlowTriggerConfig('finance.missing_invoices.detected', {})).toBeNull();
    expect(validateFlowTriggerConfig('finance.missing_invoices.detected', { unknownKey: 1 })).not.toBeNull();
  });
});

describe('Wave 49-1 finance.document_request.overdue trigger and template (#14334)', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000491';
  const REQUEST_ID = '00000000-0000-4000-8000-000000000492';

  it('normalizes finance.document_request.overdue without trusting caller counts, recipient PII, bank line notes, request IDs, or link tokens', () => {
    const res = normalizeTriggerEvent('finance.document_request.overdue', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-01-15',
      overdueRequestCount: 99,
      openItemCount: 150,
      requestId: REQUEST_ID,
      recipientName: 'Nguyen Van Secret',
      recipientEmail: 'secret@example.com',
      note: 'Confidential bank transfer note',
      bankLineDescription: 'CHUYEN TIEN HOP DONG 999',
      uploadToken: 'super-secret-upload-token-value',
    });
    expect(res).toEqual({
      eventType: 'finance.document_request.overdue',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '150',
      REQUEST_ID,
      'Nguyen Van Secret',
      'secret@example.com',
      'Confidential bank transfer note',
      'CHUYEN TIEN HOP DONG 999',
      'super-secret-upload-token-value',
      'overdueRequestCount',
      'openItemCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.document_request.overdue', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of ['overdue_d8_plus', 'overdue_d4_7', 'overdue_d1_3'] as const) {
      const valid = normalizeTriggerEvent('finance.document_request.overdue', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({ asOfDate: '2027-01-15', period: '2027-01', bucket: validBucket });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.document_request.overdue'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('documentRequest.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .filter((k) => k !== 'documentRequest.channelEmailCount')
        .some((k) =>
          /recipient|email|name|note|description|token|bankLine|requestId/i.test(k),
        ),
    ).toBe(false);
  });

  it('registers zero-setup document_request_overdue_review template with AI-off fallback, Vy-only rule, and zero auto-send', () => {
    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('document_request_overdue_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.document_request.overdue');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('documentRequest.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi email');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(document_request\.remind|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.document_request.overdue')).toEqual({});
    expect(validateFlowTriggerConfig('finance.document_request.overdue', {})).toBeNull();
    expect(validateFlowTriggerConfig('finance.document_request.overdue', { unknownKey: 1 })).not.toBeNull();
  });

  it('normalizes sign.seal_cert.expiring_soon strictly without secrets and registers seal_cert_expiring_soon_review (#14385)', () => {
    const spec = FLOW_TRIGGER_SPECS['sign.seal_cert.expiring_soon'];
    expect(spec.module).toBe('sign');
    expect(spec.confidential).toBe(true);

    const ref = normalizeTriggerEvent('sign.seal_cert.expiring_soon', {
      asOfDate: '2027-01-15',
      period: '2027-01',
      bucket: 'd14',
      mode: 'csc',
      daysUntilExpiry: 999,
      certSerial: 'SPOOF-SERIAL-001',
      certSubject: 'CN=Secret Corp',
      certIssuer: 'CN=Secret CA',
      label: 'Secret Label',
      cscBaseUrl: 'https://secret-hsm.example.com',
      cscCredentialId: 'secret-cred-id',
      credentialHint: '****1234',
      credentialKeyId: 'secret-key-id',
      credentialCiphertext: 'c2VjcmV0',
    });
    expect(ref).toEqual({
      eventType: 'sign.seal_cert.expiring_soon',
      recordId: null,
      ids: {},
      scalars: { asOfDate: '2027-01-15', period: '2027-01', bucket: 'd14' },
    });

    const badRef = normalizeTriggerEvent('sign.seal_cert.expiring_soon', {
      asOfDate: '2027-02-30',
      period: '1999-13',
      bucket: 'invalid_bucket',
    });
    expect(badRef.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    expect(
      Object.keys(spec.fields)
        .filter((k) => k !== 'sealCert.bucketLabel')
        .some((k) =>
          /serial|subject|issuer|label|url|credential|hint|cipher|secret|token|validUntil/i.test(k),
        ),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('seal_cert_expiring_soon_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('sales_contracts');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.seal_cert.expiring_soon');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.config.coworkerKey).toBe('gm');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('sealCert.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động thay đổi cấu hình');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(steps.some((s) => /^sign\.seal_config\./i.test(s.actionType))).toBe(false);

    expect(getDefaultFlowTriggerConfig('sign.seal_cert.expiring_soon')).toEqual({});
    expect(validateFlowTriggerConfig('sign.seal_cert.expiring_soon', {})).toBeNull();
    expect(validateFlowTriggerConfig('sign.seal_cert.expiring_soon', { unknownKey: 1 })).not.toBeNull();
  });

  it('normalizes sign.scheduled_send.missed strictly without PII and registers scheduled_send_missed_review (#14386)', () => {
    const spec = FLOW_TRIGGER_SPECS['sign.scheduled_send.missed'];
    expect(spec.module).toBe('sign');
    expect(spec.confidential).toBe(true);

    const ref = normalizeTriggerEvent('sign.scheduled_send.missed', {
      asOfDate: '2027-01-15',
      period: '2027-01',
      bucket: 'h24_72',
      totalAffectedCount: 999,
      envelopeId: '11111111-1111-4111-8111-111111111111',
      title: 'Secret NDA',
      signerEmail: 'secret@example.com',
      errorCode: 'RAW_ERROR_CANARY',
    });
    expect(ref).toEqual({
      eventType: 'sign.scheduled_send.missed',
      recordId: null,
      ids: {},
      scalars: { asOfDate: '2027-01-15', period: '2027-01', bucket: 'h24_72' },
    });

    const badRef = normalizeTriggerEvent('sign.scheduled_send.missed', {
      asOfDate: '2027-02-30',
      period: '1999-13',
      bucket: 'invalid_bucket',
    });
    expect(badRef.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    expect(
      Object.keys(spec.fields)
        .filter((k) => k !== 'scheduledSend.bucketLabel')
        .some((k) =>
          /title|email|uuid|envelopeId|userId|error|secret|token|label|message|text/i.test(k),
        ),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('scheduled_send_missed_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('sales_contracts');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('sign.scheduled_send.missed');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['sign']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.config.coworkerKey).toBe('gm');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('scheduledSend.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi lại');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(steps.some((s) => /^sign\.envelope\.(send|schedule_send|scheduled_send_run)/i.test(s.actionType))).toBe(false);

    expect(getDefaultFlowTriggerConfig('sign.scheduled_send.missed')).toEqual({});
    expect(validateFlowTriggerConfig('sign.scheduled_send.missed', {})).toBeNull();
    expect(validateFlowTriggerConfig('sign.scheduled_send.missed', { unknownKey: 1 })).not.toBeNull();
  });

  it('normalizes finance.balance_confirmation.disputed_unhandled strictly without PII and registers balance_confirmation_disputed_review (#14410)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const REQUEST_ID = '00000000-0000-4000-8000-000000000202';
    const PARTY_ID = '00000000-0000-4000-8000-000000000303';
    const res = normalizeTriggerEvent('finance.balance_confirmation.disputed_unhandled', {
      legalEntityId: ENTITY_ID,
      requestId: REQUEST_ID,
      partyId: PARTY_ID,
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      disputedTotalCount: 99,
      triageFailedCount: 55,
      entityName: 'Secret Entity Co',
      partyName: 'Secret Partner JSC',
      partyTaxCode: '0123456789',
      responderName: 'Tran Van Secret',
      disputeNote: 'Disputed amount mismatch invoice 888',
      disputeClaimedAmount: '999999999',
      linkTokenHash: 'deadbeefcafebabe',
    });
    expect(res).toEqual({
      eventType: 'finance.balance_confirmation.disputed_unhandled',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      REQUEST_ID,
      PARTY_ID,
      'Secret Entity Co',
      'Secret Partner JSC',
      '0123456789',
      'Tran Van Secret',
      'Disputed amount mismatch invoice 888',
      '999999999',
      'deadbeefcafebabe',
      'disputedTotalCount',
      'triageFailedCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.balance_confirmation.disputed_unhandled', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'triage_failed',
      'disputed_unhandled_d8_plus',
      'triage_pending_stale',
      'disputed_unhandled_d4_7',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.balance_confirmation.disputed_unhandled', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.balance_confirmation.disputed_unhandled'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('balanceConfirmation.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('balanceConfirmation.'.length))
        .some((k) => /party|tax|responder|name|note|token|email|claim|amount|requestId|entityName/i.test(k)),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('balance_confirmation_disputed_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.balance_confirmation.disputed_unhandled');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('balanceConfirmation.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi email');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(balance_confirmation|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.balance_confirmation.disputed_unhandled')).toEqual({});
    expect(validateFlowTriggerConfig('finance.balance_confirmation.disputed_unhandled', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.balance_confirmation.disputed_unhandled', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.einvoice_notice.pending_followup strictly without PII and registers einvoice_notice_pending_review (#14436)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const DRAFT_ID = '00000000-0000-4000-8000-000000000202';
    const NOTICE_ID = '00000000-0000-4000-8000-000000000303';
    const MAIL_ID = '00000000-0000-4000-8000-000000000404';
    const res = normalizeTriggerEvent('finance.einvoice_notice.pending_followup', {
      legalEntityId: ENTITY_ID,
      draftId: DRAFT_ID,
      noticeId: NOTICE_ID,
      buyerNoticeMailId: MAIL_ID,
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      pendingTotalCount: 99,
      formTodoCount: 55,
      correctText: 'Cong ty TNHH Bi Mat 123',
      correct_text: '123 Duong Bi Mat',
      partyName: 'Secret Buyer JSC',
      buyerTaxCode: '0123456789',
      invoiceNumber: '00000999',
      entityName: 'Secret Seller Co',
    });
    expect(res).toEqual({
      eventType: 'finance.einvoice_notice.pending_followup',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      DRAFT_ID,
      NOTICE_ID,
      MAIL_ID,
      'Cong ty TNHH Bi Mat 123',
      '123 Duong Bi Mat',
      'Secret Buyer JSC',
      '0123456789',
      '00000999',
      'Secret Seller Co',
      'pendingTotalCount',
      'formTodoCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.einvoice_notice.pending_followup', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'pending_d8_plus',
      'pending_d4_7',
      'pending_d1_3',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.einvoice_notice.pending_followup', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.einvoice_notice.pending_followup'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('einvoiceNotice.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('einvoiceNotice.'.length))
        .some((k) =>
          /(?:correctText|correct_text|partyName|buyerTax|taxCode|invoiceNumber|draftId|noticeId|mailId|createdBy|Email|^email|token|entityName)/i.test(k) &&
          k !== 'buyerNoticeMailLinkedCount',
        ),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('einvoice_notice_pending_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.einvoice_notice.pending_followup');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    for (const s of steps) {
      expect(s.id.length).toBeLessThanOrEqual(40);
    }
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('einvoiceNotice.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi email');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(einvoice|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.einvoice_notice.pending_followup')).toEqual({});
    expect(validateFlowTriggerConfig('finance.einvoice_notice.pending_followup', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.einvoice_notice.pending_followup', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.misa_amis_push.attention_needed strictly without PII and registers misa_amis_push_attention_review (#14433)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const CONNECTION_ID = '00000000-0000-4000-8000-000000000202';
    const SOURCE_ID = '00000000-0000-4000-8000-000000000303';
    const ORG_REFID = '00000000-0000-4000-8000-000000000404';
    const res = normalizeTriggerEvent('finance.misa_amis_push.attention_needed', {
      legalEntityId: ENTITY_ID,
      connectionId: CONNECTION_ID,
      sourceId: SOURCE_ID,
      org_refid: ORG_REFID,
      org_refno: 'PC2027-000999',
      reason: 'MISA refused: party Alpha tax 0311112222 amount 888999',
      partyName: 'Secret Partner JSC',
      amount: '999999999',
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      attentionTotalCount: 99,
      ambiguousOver3dCount: 55,
    });
    expect(res).toEqual({
      eventType: 'finance.misa_amis_push.attention_needed',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      CONNECTION_ID,
      SOURCE_ID,
      ORG_REFID,
      'PC2027-000999',
      'MISA refused',
      '0311112222',
      'Secret Partner JSC',
      '888999',
      '999999999',
      'attentionTotalCount',
      'ambiguousOver3dCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.misa_amis_push.attention_needed', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'ambiguous_over_3d',
      'sent_over_24h',
      'failed_or_refused',
      'stuck_queued_or_sending',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.misa_amis_push.attention_needed', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.misa_amis_push.attention_needed'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(spec.fields['misaAmisPush.sentOver24hCount']).toEqual({ kind: 'number' });
    expect(Object.keys(spec.fields).every((k) => k.startsWith('misaAmisPush.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('misaAmisPush.'.length))
        .some((k) => /reason|refid|refno|party|tax|name|note|token|email|amount|digest|params|sourceId|connectionId|requestedBy/i.test(k)),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('misa_amis_push_attention_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.misa_amis_push.attention_needed');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.every((s) => s.id.length <= 40)).toBe(true);
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('misaAmisPush.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động thử lại hay đẩy lại');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(misa_amis|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.misa_amis_push.attention_needed')).toEqual({});
    expect(validateFlowTriggerConfig('finance.misa_amis_push.attention_needed', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.misa_amis_push.attention_needed', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.bank_feed.sync_attention strictly without PII and registers bank_feed_sync_attention_review (#14459)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const CONNECTION_ID = '00000000-0000-4000-8000-000000000202';
    const FEED_ID = '00000000-0000-4000-8000-000000000303';
    const res = normalizeTriggerEvent('finance.bank_feed.sync_attention', {
      legalEntityId: ENTITY_ID,
      connectionId: CONNECTION_ID,
      feedAccountId: FEED_ID,
      bank_account: '112101',
      bankAccount: '112101',
      external_account_id: 'VCB-0071001234567',
      externalAccountId: 'VCB-0071001234567',
      account_number: '0071001234567',
      accountNumber: '0071001234567',
      display_name: 'Secret Vietcombank Feed',
      status_reason: 'token expired 999',
      cursor: 'cursor-secret-xyz',
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      attentionTotalCount: 99,
      credentialsCount: 55,
    });
    expect(res).toEqual({
      eventType: 'finance.bank_feed.sync_attention',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      CONNECTION_ID,
      FEED_ID,
      '112101',
      'VCB-0071001234567',
      '0071001234567',
      'Secret Vietcombank Feed',
      'token expired',
      'cursor-secret-xyz',
      'attentionTotalCount',
      'credentialsCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.bank_feed.sync_attention', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'action_required',
      'transient_failure',
      'stale_or_never_synced',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.bank_feed.sync_attention', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.bank_feed.sync_attention'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('bankFeed.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('bankFeed.'.length))
        .some((k) => /bank_account|bankAccount|external|accountNumber|account_number|cursor|displayName|statusReason|reason|connectionId|createdBy|token|secret/i.test(k)),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('bank_feed_sync_attention_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.bank_feed.sync_attention');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.every((s) => s.id.length <= 40)).toBe(true);
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('bankFeed.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động kết nối lại');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(bank_feed|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.bank_feed.sync_attention')).toEqual({});
    expect(validateFlowTriggerConfig('finance.bank_feed.sync_attention', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.bank_feed.sync_attention', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.einvoice_draft.stuck_or_failed strictly without PII and registers einvoice_draft_attention_review (#14457)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const DRAFT_ID = '00000000-0000-4000-8000-000000000202';
    const SERIES_ID = '00000000-0000-4000-8000-000000000303';
    const FILE_ID = '00000000-0000-4000-8000-000000000404';
    const res = normalizeTriggerEvent('finance.einvoice_draft.stuck_or_failed', {
      legalEntityId: ENTITY_ID,
      draftId: DRAFT_ID,
      seriesId: SERIES_ID,
      signedFileId: FILE_ID,
      buyerTaxCode: '0311112222',
      buyerName: 'Secret Buyer JSC',
      buyerEmail: 'buyer@secret.test',
      buyerAddress: '99 Secret Street',
      total: '999999999',
      errorCode: 'REJECTED_BY_TAX_AUTHORITY',
      errorMessage: 'Free text error from provider',
      issuedNumber: '0000123',
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      attentionTotalCount: 99,
      failedCount: 55,
    });
    expect(res).toEqual({
      eventType: 'finance.einvoice_draft.stuck_or_failed',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      DRAFT_ID,
      SERIES_ID,
      FILE_ID,
      '0311112222',
      'Secret Buyer JSC',
      'buyer@secret.test',
      '99 Secret Street',
      '999999999',
      'REJECTED_BY_TAX_AUTHORITY',
      'Free text error',
      '0000123',
      'attentionTotalCount',
      'failedCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.einvoice_draft.stuck_or_failed', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'failed_or_rejected',
      'stuck_submitting_or_pending',
      'issued_missing_files',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.einvoice_draft.stuck_or_failed', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.einvoice_draft.stuck_or_failed'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('einvoiceDraft.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('einvoiceDraft.'.length))
        .some((k) =>
          /buyer|tax|name|address|email|identity|nationality|amount|^subtotal$|^vat$|^total$|currency|issuedNumber|authority|providerRef|errorCode|errorMessage|lateReason|idempotency|seriesId|signedFileId|pdfFileId|connectionId|createdBy|draftId|note|token|party/i.test(
            k,
          ),
        ),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('einvoice_draft_attention_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.einvoice_draft.stuck_or_failed');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.every((s) => s.id.length <= 40)).toBe(true);
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('einvoiceDraft.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động phát hành hay thử lại');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(einvoice|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.einvoice_draft.stuck_or_failed')).toEqual({});
    expect(validateFlowTriggerConfig('finance.einvoice_draft.stuck_or_failed', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.einvoice_draft.stuck_or_failed', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.stock_count.draft_overdue strictly without PII and registers stock_count_draft_overdue_review (#14483)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const COUNT_ID = '00000000-0000-4000-8000-000000000202';
    const WAREHOUSE_ID = '00000000-0000-4000-8000-000000000303';
    const ITEM_ID = '00000000-0000-4000-8000-000000000404';
    const VOUCHER_ID = '00000000-0000-4000-8000-000000000505';
    const USER_ID = '00000000-0000-4000-8000-000000000606';
    const res = normalizeTriggerEvent('finance.stock_count.draft_overdue', {
      legalEntityId: ENTITY_ID,
      countId: COUNT_ID,
      stockCountId: COUNT_ID,
      warehouseId: WAREHOUSE_ID,
      itemId: ITEM_ID,
      voucherId: VOUCHER_ID,
      createdBy: USER_ID,
      note: 'Secret shelf variance note 98765',
      itemName: 'Premium Robusta Coffee 5kg',
      countedQuantity: '125.5',
      unitCost: '450000',
      amount: '56475000',
      lossNormPercent: '1.50',
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
      attentionTotalCount: 99,
      overdue30dCount: 55,
    });
    expect(res).toEqual({
      eventType: 'finance.stock_count.draft_overdue',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      '99',
      '55',
      COUNT_ID,
      WAREHOUSE_ID,
      ITEM_ID,
      VOUCHER_ID,
      USER_ID,
      'Secret shelf variance note',
      '98765',
      'Premium Robusta Coffee',
      '125.5',
      '450000',
      '56475000',
      '1.50',
      'attentionTotalCount',
      'overdue30dCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.stock_count.draft_overdue', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'overdue_30d',
      'overdue_14d',
      'overdue_7d',
      'prior_month_draft',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.stock_count.draft_overdue', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.stock_count.draft_overdue'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('stockCount.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('stockCount.'.length))
        .some((k) => /note|amount|cost|price|quantity|item|warehouse|voucher|createdBy|confirmedBy|lossNorm|user|token|secret/i.test(k)),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('stock_count_draft_overdue_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.stock_count.draft_overdue');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.every((s) => s.id.length <= 40)).toBe(true);
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).toContain('stockCount.bucketLabel');
    expect(String(steps[1]?.config.description)).toContain('không tự động xác nhận hay ghi nhận bút toán');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(stock|voucher|journal)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.stock_count.draft_overdue')).toEqual({});
    expect(validateFlowTriggerConfig('finance.stock_count.draft_overdue', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.stock_count.draft_overdue', { unknownKey: 1 }),
    ).not.toBeNull();
  });

  it('normalizes finance.disbursement_batch.attention_needed strictly without PII and registers disbursement_batch_attention_review (#14500)', () => {
    const ENTITY_ID = '00000000-0000-4000-8000-000000000101';
    const BATCH_ID = '00000000-0000-4000-8000-000000000202';
    const PROPOSAL_ID = '00000000-0000-4000-8000-000000000303';
    const USER_ID = '00000000-0000-4000-8000-000000000404';
    const res = normalizeTriggerEvent('finance.disbursement_batch.attention_needed', {
      legalEntityId: ENTITY_ID,
      batchId: BATCH_ID,
      proposalId: PROPOSAL_ID,
      approvedBy: USER_ID,
      cancelledBy: USER_ID,
      provider: 'disbursement_tingee',
      vendorName: 'Secret Supplier Co Ltd',
      bankAccountNumber: '19039998887776',
      reference: 'LUDY-abcdef012345678901234567',
      cancelReason: 'Bank timeout error code 999',
      totalAmount: '88888888',
      attentionTotalVnd: '99999999',
      attentionTotalCount: 42,
      ambiguousCount: 17,
      asOfDate: '2027-01-15',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(res).toEqual({
      eventType: 'finance.disbursement_batch.attention_needed',
      recordId: ENTITY_ID,
      ids: { legalEntityId: ENTITY_ID },
      scalars: { asOfDate: '2027-01-15', period: null, bucket: null },
    });
    const serialized = JSON.stringify(res);
    for (const secret of [
      BATCH_ID,
      PROPOSAL_ID,
      USER_ID,
      'disbursement_tingee',
      'Secret Supplier Co Ltd',
      '19039998887776',
      'LUDY-abcdef012345678901234567',
      'Bank timeout error code 999',
      '88888888',
      '99999999',
      '42',
      '17',
      'attentionTotalVnd',
      'attentionTotalCount',
      'ambiguousCount',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const invalidDate = normalizeTriggerEvent('finance.disbursement_batch.attention_needed', {
      legalEntityId: ENTITY_ID,
      asOfDate: '2027-02-31',
      period: '2027-Q1',
      bucket: 'bogus_bucket',
    });
    expect(invalidDate.scalars).toEqual({ asOfDate: null, period: null, bucket: null });

    for (const validBucket of [
      'ambiguous',
      'failed',
      'partial',
      'stuck_queued_or_submitting',
    ] as const) {
      const valid = normalizeTriggerEvent('finance.disbursement_batch.attention_needed', {
        legalEntityId: ENTITY_ID,
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
      expect(valid.scalars).toEqual({
        asOfDate: '2027-01-15',
        period: '2027-01',
        bucket: validBucket,
      });
    }

    const spec = FLOW_TRIGGER_SPECS['finance.disbursement_batch.attention_needed'];
    expect(spec.module).toBe('finance');
    expect(spec.confidential).toBe(false);
    expect(Object.keys(spec.fields).every((k) => k.startsWith('disbursementBatch.'))).toBe(true);
    expect(
      Object.keys(spec.fields)
        .map((k) => k.slice('disbursementBatch.'.length))
        .some((k) => /vendor|supplier|party|bank|account|number|ref|reason|error|note|proposal|batchId|approvedBy|cancelledBy|user|token|secret|provider/i.test(k)),
    ).toBe(false);

    const tpl = FLOW_STARTER_TEMPLATE_BY_KEY.get('disbursement_batch_attention_review');
    expect(tpl).toBeDefined();
    expect(tpl!.category).toBe('finance_ar');
    expect(tpl!.triggerType).toBe('schedule');
    expect(tpl!.triggerEvent).toBe('finance.disbursement_batch.attention_needed');
    expect(tpl!.triggerConfig).toEqual({});
    expect(tpl!.requiredModules).toEqual(['finance']);
    expect(tpl!.hasAiStep).toBe(true);

    const copy = `${tpl!.titleVi}\n${tpl!.titleEn}\n${tpl!.descriptionVi}\n${tpl!.descriptionEn}`;
    expect(tpl!.descriptionVi.length).toBeLessThanOrEqual(500);
    expect(tpl!.descriptionEn.length).toBeLessThanOrEqual(500);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(copy).not.toMatch(/\bAsk\s+\w+/i);

    const steps = tpl!.buildSteps({ builtinKey: 'generic' });
    expect(() => zFlowSteps.parse(steps)).not.toThrow();
    expect(steps.every((s) => s.id.length <= 40)).toBe(true);
    expect(steps.map((s) => s.actionType)).toEqual([
      'ai.summarize',
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(steps[0]?.kind).toBe('ai');
    expect(steps[0]?.onAiUnavailable).toBe('use_deterministic_fallback');
    expect(steps[0]?.config.fallbackText).toBeUndefined();
    expect(steps[0]?.config.sourceText).toBeUndefined();
    expect(String(steps[1]?.config.title)).not.toContain('{{');
    expect(String(steps[1]?.config.description)).not.toContain('{{');
    expect(String(steps[1]?.config.description)).toContain('Chi hộ nhà cung cấp');
    expect(String(steps[1]?.config.description)).toContain('không tự động gửi lại, hủy hay ghi nhận bút toán');
    expect(steps[2]?.config).toEqual({ kind: 'kernel.flow_notice' });
    expect(
      steps.some((s) => /^finance\.(disbursement|voucher|journal|supplier)/i.test(s.actionType)),
    ).toBe(false);

    expect(getDefaultFlowTriggerConfig('finance.disbursement_batch.attention_needed')).toEqual({});
    expect(validateFlowTriggerConfig('finance.disbursement_batch.attention_needed', {})).toBeNull();
    expect(
      validateFlowTriggerConfig('finance.disbursement_batch.attention_needed', { unknownKey: 1 }),
    ).not.toBeNull();
  });
});
