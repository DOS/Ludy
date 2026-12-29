// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Flows outbox trigger normalizers (#13571).
import { describe, expect, it } from 'vitest';
import { normalizeTriggerEvent } from '../src/automation-flow-triggers.ts';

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
