// SPDX-License-Identifier: AGPL-3.0-only
// The budget check is asked what a call is projected to cost, also when the caller passed no `expected` (#5823): a text call is projected at a default,
// so the check can refuse it; a call on its own rule (the external agent gateway) is still projected at zero.
import { AiBudgetExhaustedError, type AiCall } from '@ludy/agent';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberVyRuntime, Runtime, SystemActor } from '@ludy/kernel-runtime';
import { describe, expect, it } from 'vitest';
import { memberVyRunMeter, systemMeter } from '../src/ai-meter.ts';

const price = { inputPerMTok: '3', outputPerMTok: '15' };

// A runtime that answers a reservation like the database does: refused when what is left is not above the projected cost.
function runtimeWithLeft(left: string) {
  const asked: { command: string; input: Record<string, unknown> }[] = [];
  const runtime = {
    execute: async (command: string, input: Record<string, unknown>) => {
      asked.push({ command, input });
      const projected = new Decimal(String(input.projectedCost ?? '0'));
      return new Decimal(left).greaterThan(projected) ? { allowed: true, reservationId: 'res-1' } : { allowed: false, scope: 'org', retryAt: null };
    },
  } as unknown as Runtime;
  return { runtime, asked };
}

const call = (feature: AiCall['feature'], expected?: AiCall['expected']): AiCall => ({ feature, module: feature.split('.')[0] as string, orgId: 'org-1', agentId: null, ...(expected ? { expected } : {}) });

describe('the AI meter projects a call that passed no expected usage', () => {
  it('asks the check for the default projection of a text call, priced', async () => {
    const { runtime, asked } = runtimeWithLeft('10');
    await systemMeter(runtime, { price }).admit(call('finance.ask_books'));
    // 4000 tokens in at 3 and 8192 out at 15 per million.
    expect(asked[0]?.input.projectedCost).toBe('0.134880');
  });

  it('refuses a text call whose projection exceeds what is left of the budget', async () => {
    const { runtime, asked } = runtimeWithLeft('0.100000');
    await expect(systemMeter(runtime, { price }).admit(call('finance.ask_books'))).rejects.toBeInstanceOf(AiBudgetExhaustedError);
    expect(asked).toHaveLength(1);
  });

  it('still prefers what the caller expects, and projects a call on its own rule at zero', async () => {
    const { runtime, asked } = runtimeWithLeft('0.100000');
    const meter = systemMeter(runtime, { price });
    await meter.admit(call('meetings.sales_insight', { inputTokens: 1000, outputTokens: 100 }));
    expect(asked[0]?.input.projectedCost).toBe('0.004500');
    await meter.admit(call('kernel.coworker_chat'));
    expect(asked[1]?.input.projectedCost).toBe('0');
  });

  it('projects nothing when no price is set: calls are counted, no budget can be spent', async () => {
    const { runtime, asked } = runtimeWithLeft('0.000001');
    await systemMeter(runtime, {}).admit(call('finance.ask_books'));
    expect(asked[0]?.input.projectedCost).toBe('0');
  });

  it('asks a member Vy run the same projection, in the run check and in the reservation', async () => {
    const { runtime, asked } = runtimeWithLeft('10');
    const checks: { command: string; input: unknown }[] = [];
    const vy = { query: async (command: string, input: unknown) => void checks.push({ command, input }) } as unknown as MemberVyRuntime;
    const actor = { type: 'system', component: 'test' } as unknown as SystemActor;
    const meter = memberVyRunMeter({ runtime, vy, actor, orgId: 'org-1', agentId: 'agent-1', price });
    await meter.admit(call('notes.summary'));
    expect(checks).toEqual([{ command: 'kernel.member_vy.run.check', input: { projectedCost: '0.134880' } }]);
    expect(asked[0]?.input.projectedCost).toBe('0.134880');
  });
});
