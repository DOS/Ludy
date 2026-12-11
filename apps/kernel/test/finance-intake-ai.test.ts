// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { intakeClassifyAi, runIntakeTier2Ai } from '../src/finance-intake-ai.ts';

describe('runIntakeTier2Ai', () => {
  it('releases the DraftBudget concurrency slot after a resolved call so subsequent uploads succeed', async () => {
    let calls = 0;
    const ai = intakeClassifyAi(
      {
        classifyIntakeDocument: async () => {
          calls += 1;
          return {
            aiStatus: 'ok',
            targetKind: 'purchase_invoice',
            direction: 'purchase',
            confidenceTier: 'medium',
            reason: 'Receipt layout detected',
          };
        },
      },
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 20 }),
    );

    const first = await runIntakeTier2Ai(ai, 'org-1', 'user-1', {
      filename: 'a.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });
    const second = await runIntakeTier2Ai(ai, 'org-1', 'user-1', {
      filename: 'b.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });

    expect(first.aiStatus).toBe('ok');
    expect(second.aiStatus).toBe('ok');
    expect(calls).toBe(2);
  });

  it('releases the DraftBudget concurrency slot even when the model call rejects', async () => {
    let attempt = 0;
    const ai = intakeClassifyAi(
      {
        classifyIntakeDocument: async () => {
          attempt += 1;
          if (attempt === 1) throw new Error('transient provider failure');
          return {
            aiStatus: 'ok',
            targetKind: 'purchase_invoice',
            direction: 'purchase',
            confidenceTier: 'medium',
            reason: 'Recovered on retry',
          };
        },
      },
      new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 20 }),
    );

    await expect(
      runIntakeTier2Ai(ai, 'org-1', 'user-1', {
        filename: 'a.pdf',
        contentType: 'application/pdf',
        language: 'vi',
      }),
    ).rejects.toThrow('transient provider failure');

    const second = await runIntakeTier2Ai(ai, 'org-1', 'user-1', {
      filename: 'b.pdf',
      contentType: 'application/pdf',
      language: 'vi',
    });
    expect(second.aiStatus).toBe('ok');
    expect(attempt).toBe(2);
  });
});
