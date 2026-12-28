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
