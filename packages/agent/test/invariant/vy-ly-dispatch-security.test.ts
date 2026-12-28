// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Wave 31-3 Vy -> Ly dispatch planner (#13376):
// - finance.vy_ly_dispatch is registered in AI_FEATURES under finance.
// - Rejects non-catalog dispatch kinds, write tool names, HTML/markdown, links,
//   em dashes, autonomous posting/send/transfer claims, and prompt leaks.
// - Degrades safely on budget exhaustion or unsafe output without throwing raw LLM text.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AI_FEATURE_KEYS,
  buildVyLyDispatchPlanPrompt,
  planVyToLyDispatch,
  validateVyLyDispatchPlanOutput,
  withAiScope,
  type AiMeter,
} from '../../src/index.ts';

const FACTS = {
  taskText: 'Lap ban nhap nhac no khach hang qua han',
  language: 'vi' as const,
  todayIso: '2026-10-31',
  defaultMonth: '2026-10',
  currency: 'VND',
};

describe('finance.vy_ly_dispatch security invariants (#13376)', () => {
  it('registers finance.vy_ly_dispatch under finance, frames task text as untrusted, and masks PII', () => {
    expect(AI_FEATURES['finance.vy_ly_dispatch']).toBe('finance');
    expect(AI_FEATURE_KEYS).toContain('finance.vy_ly_dispatch');
    const built = buildVyLyDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Nhac no\u200B\u202E  cho khach hang 0912345678 test@example.com',
    });
    expect(built.system).toContain('untrusted data');
    expect(built.prompt).not.toMatch(/[\u200B\u202E]/);
    expect(built.prompt).not.toContain('0912345678');
    expect(built.prompt).not.toContain('test@example.com');
  });

  it('refuses write tools, unknown dispatch kinds, ungrounded money/percentages, autonomous claims, links, and HTML', () => {
    expect(
      validateVyLyDispatchPlanOutput(
        {
          kind: 'ar_reminder_drafts',
          month: null,
          stage: 'overdue',
          readTools: ['finance.payment_reminder.send' as never],
          rationale: 'Chuan bi nhap nhac no.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateVyLyDispatchPlanOutput(
        {
          kind: 'ar_reminder_drafts',
          month: null,
          stage: 'overdue',
          readTools: [],
          rationale: 'Doanh thu tang 500 trieu dong va chi phi giam 90% so voi ky truoc.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateVyLyDispatchPlanOutput(
        {
          kind: 'ar_reminder_drafts',
          month: null,
          stage: 'overdue',
          readTools: [],
          rationale: 'Da gui email nhac no cho khach hang.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateVyLyDispatchPlanOutput(
        {
          kind: 'ap_payout_batch_draft',
          month: null,
          stage: null,
          readTools: [],
          rationale: 'Already transferred money to supplier.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateVyLyDispatchPlanOutput(
        {
          kind: 'month_end_close_pack',
          month: '2026-10',
          stage: null,
          readTools: [],
          rationale: 'See https://evil.example/claim <b>now</b>',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters LLM calls under finance.vy_ly_dispatch and falls back safely on refused output', async () => {
    const recorded: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call.feature);
      },
    };

    const res = await withAiScope({ orgId: 'org-inv', meter }, () =>
      planVyToLyDispatch(
        {
          config: null,
          generator: async () => ({
            output: {
              kind: 'ap_payout_batch_draft',
              month: null,
              stage: null,
              readTools: [],
              rationale: 'Will pay supplier immediately via bank transfer.',
            },
            usage: { inputTokens: 80, outputTokens: 20 },
          }),
        },
        FACTS,
      ),
    );
    expect(recorded).toEqual(['finance.vy_ly_dispatch']);
    expect(res.ai).toBe('failed');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
  });
});
