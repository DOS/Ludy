// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 37-5 (#13755):
//   - sign.renewal_brief reuse in Ludy Flows ai.summarize deterministic AI-off fallback
//   - sign_ops_pulse routine domain read registration and deterministic prompt parser
//   - sign.obligation.renewal_due trigger and sign_renewal_draft_proposal template metadata
import { describe, expect, it } from 'vitest';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  VY_ROUTINE_DOMAIN_READS,
} from '@ludy/kernel-contract';
import {
  VY_ROUTINE_DRAFT_DOMAIN_READS,
  parseVyRoutineDraftDeterministic,
} from '../src/vy-routine.ts';
import { runFlowAiDeterministicFallback } from '../src/automation-flows.ts';

describe('Wave 37-5 sign renewal brief flow fallback & sign_ops_pulse (#13755)', () => {
  it('registers sign.obligation.renewal_due and sign_ops_pulse in contracts', () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.obligation.renewal_due');
    expect(VY_ROUTINE_DOMAIN_READS).toContain('sign_ops_pulse');
    expect(VY_ROUTINE_DRAFT_DOMAIN_READS).toContain('sign_ops_pulse');
  });

  it('prefers buildDeterministicRenewalBrief over fallbackText for renewal_brief so no raw UUID leaks', () => {
    const res = runFlowAiDeterministicFallback(
      {
        kind: 'ai.summarize',
        language: 'vi',
        purpose: 'renewal_brief',
        sourceText: 'Signed contract renewal due (standalone, bucket d7, 5 days remaining).',
        facts: {
          'envelope.sourceKind': 'standalone',
          'obligation.bucket': 'd7',
          'obligation.daysUntilRenewal': 5,
        },
        fallbackText: 'Raw UUID 11111111-2222-3333-4444-555555555555 should not leak.',
      },
      'AI_OFF',
    );
    expect(res.mode).toBe('ai_fallback');
    expect(res.tainted).toBe(false);
    expect(res.tokensIn).toBe(0);
    expect(res.tokensOut).toBe(0);
    expect(res.reasonCode).toBe('AI_OFF');
    const summary = (res.output as { summary: string }).summary;
    expect(summary).toContain('1 hợp đồng');
    expect(summary).not.toContain('11111111-2222-3333-4444-555555555555');
    expect(summary).not.toMatch(/[\u2013\u2014]/);
    expect(summary).not.toMatch(/trợ lý|assistant/iu);
  });

  it('falls back to buildDeterministicRenewalBrief when fallbackText is omitted (vi and en)', () => {
    const viRes = runFlowAiDeterministicFallback(
      {
        kind: 'ai.summarize',
        language: 'vi',
        purpose: 'renewal_brief',
        sourceText: '',
        facts: {
          'obligation.bucket': 'd14',
          'obligation.daysUntilRenewal': 12,
          'obligation.renewalNoticeDays': 15,
        },
      },
      'AI_OFF',
    );
    const viSummary = (viRes.output as { summary: string }).summary;
    expect(viSummary).toContain('1 hợp đồng');
    expect(viSummary).toContain('1 đang trong hạn báo trước');
    expect(viSummary).not.toMatch(/[\u2013\u2014]/);
    expect(viSummary).not.toMatch(/trợ lý|assistant/iu);

    const enRes = runFlowAiDeterministicFallback(
      {
        kind: 'ai.summarize',
        language: 'en',
        purpose: 'renewal_brief',
        sourceText: '',
        facts: {
          'obligation.bucket': 'd30',
          'obligation.daysUntilRenewal': 25,
          'obligation.renewalNoticeDays': 15,
        },
      },
      'AI_OFF',
    );
    const enSummary = (enRes.output as { summary: string }).summary;
    expect(enSummary).toContain('1 contracts are approaching renewal');
    expect(enSummary).not.toMatch(/[\u2013\u2014]/);
  });

  it('extracts sign_ops_pulse deterministically for Vietnamese and English eSign ops prompts', () => {
    const viDraft = parseVyRoutineDraftDeterministic({
      prompt: 'Thứ Hai 8h sáng nhờ Vy kiểm tra gia hạn hợp đồng eSign và hồ sơ sau niêm phong',
      locale: 'vi',
    });
    expect(viDraft.coworkerPlan.some((step) => step.domainRead === 'sign_ops_pulse')).toBe(true);
    expect(viDraft.source).toBe('deterministic');
    expect(viDraft.tainted).toBe(true);

    const enDraft = parseVyRoutineDraftDeterministic({
      prompt: 'Every Monday at 9am check eSign contract renewals and post-seal backlog',
      locale: 'en',
    });
    expect(enDraft.coworkerPlan.some((step) => step.domainRead === 'sign_ops_pulse')).toBe(true);

    // Ensure accounting phrase "cuối kỳ kết chuyển" never triggers eSign ops pulse.
    const closingDraft = parseVyRoutineDraftDeterministic({
      prompt: 'Cuối kỳ kết chuyển doanh thu chi phí và rà soát sổ sách',
      locale: 'vi',
    });
    expect(closingDraft.coworkerPlan.some((step) => step.domainRead === 'sign_ops_pulse')).toBe(false);
  });
});
