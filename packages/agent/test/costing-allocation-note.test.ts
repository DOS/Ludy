// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  CostingAllocationNoteCoworker,
  checkCostingAllocationNoteOutput,
  costingAllocationNotePrompt,
  deterministicCostingAllocationNoteFallback,
  type AiConfig,
  type CostingAllocationNoteFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://localhost:0',
  apiKey: 'stub',
  model: 'stub',
};

const BASE_FACTS: CostingAllocationNoteFacts = {
  month: '2026-10',
  method: 'revenue_share',
  regime: 'tt99',
  currency: 'VND',
  totalOverhead: '100000000',
  poolAccountCount: 2,
  targetCount: 2,
  topWeightPct: '60.00',
  topAllocatedAmount: '60000000',
  secondWeightPct: '40.00',
  minWeightPct: '40.00',
  minAllocatedAmount: '40000000',
  weightSpreadPct: '20.00',
  language: 'vi',
};

describe('finance.costing_allocation_note (#13358)', () => {
  it('registers finance.costing_allocation_note under finance budget in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.costing_allocation_note']).toBe('finance');
  });

  it('builds a strictly anonymized zero-PII prompt with no project names, codes, or UUIDs', () => {
    const prompt = costingAllocationNotePrompt(BASE_FACTS);
    expect(prompt).toContain('totalOverhead=100000000');
    expect(prompt).toContain('topWeightPct=60.00');
    expect(prompt).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(prompt).not.toContain('PRJ-');
  });

  it('produces valid deterministic VI and EN fallbacks that pass the tainted-output guard', () => {
    const vi = deterministicCostingAllocationNoteFallback(BASE_FACTS);
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: vi })).toEqual({ kind: 'note', note: vi });

    const enFacts: CostingAllocationNoteFacts = { ...BASE_FACTS, language: 'en', currency: 'USD', totalOverhead: '350.00', topAllocatedAmount: '210.00', minAllocatedAmount: '140.00' };
    const en = deterministicCostingAllocationNoteFallback(enFacts);
    expect(checkCostingAllocationNoteOutput(enFacts, { note: en })).toEqual({ kind: 'note', note: en });
  });

  it('refuses ungrounded numbers, negative signs, HTML, markdown, links, UUIDs, promises, and unhedged claims', () => {
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát 999.000.000 VND.' })).toMatchObject({ kind: 'none', code: 'UNGROUNDED_NUMBER' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát -100 VND.' })).toMatchObject({ kind: 'none', code: 'NEGATIVE' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát <b>100.000.000 VND</b>.' })).toMatchObject({ kind: 'none', code: 'HTML' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: '**Vui lòng rà soát** 100.000.000 VND.' })).toMatchObject({ kind: 'none', code: 'FORMAT' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát https://evil.example.' })).toMatchObject({ kind: 'none', code: 'LINK' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Vui lòng rà soát 11111111-1111-1111-1111-111111111111.' })).toMatchObject({ kind: 'none', code: 'UUID' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Hệ thống đã ghi sổ 100.000.000 VND.' })).toMatchObject({ kind: 'none', code: 'PROMISE' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Hệ thống đã được phân bổ 100.000.000 VND.' })).toMatchObject({ kind: 'none', code: 'PROMISE' });
    expect(checkCostingAllocationNoteOutput({ ...BASE_FACTS, language: 'en' }, { note: 'Please review the voucher. It has been approved and posted.' })).toMatchObject({ kind: 'none', code: 'PROMISE' });
    expect(checkCostingAllocationNoteOutput(BASE_FACTS, { note: 'Tổng chi phí là 100.000.000 VND.' })).toMatchObject({ kind: 'none', code: 'UNHEDGED' });
  });

  it('passes valid hedged coworker output through CostingAllocationNoteCoworker', async () => {
    const coworker = new CostingAllocationNoteCoworker(STUB_CONFIG, async () => ({
      output: {
        note: 'Kỳ 2026-10, vui lòng rà soát 100.000.000 VND từ 2 tài khoản chi phí chung phân bổ cho 2 đối tượng (cao nhất 60.00%, thấp nhất 40.00%, chênh lệch 20.00 điểm %).',
      },
      usage: { inputTokens: 10, outputTokens: 20 },
    }));
    let seenTokens = 0;
    const res = await coworker.draft(BASE_FACTS, (u) => {
      seenTokens = u.inputTokens + u.outputTokens;
    });
    expect(res.kind).toBe('note');
    expect(seenTokens).toBe(30);
  });
});
