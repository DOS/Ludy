// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy checking published decisions and action items for a payment-promise date (#6098, ADR-0049 stage A):
// a system text and a user text in, the answer text and its token counts out, through the budget meter under its own key (meetings.pay_promise, #3029)
// and the deployment's OpenAI-compatible endpoint. The model is given no tools and no output schema: its answer is text that the checks in
// member-vy/meeting-pay-promise.ts verify against the cited line. This file is org-level code, so it takes plain strings. Nothing here logs prompts or answers.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class PayPromiseModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'PAY_PROMISE_TIMEOUT' : 'PAY_PROMISE_FAILED');
    this.name = 'PayPromiseModelError';
    this.kind = kind;
  }
}

/** The hard limit of one run's call, in milliseconds: the member waits for it. */
export const PAY_PROMISE_TIMEOUT_MS = 60_000;

/** The model returns a single short JSON object with the line number and ISO date. */
export const PAY_PROMISE_MAX_OUTPUT_TOKENS = 200;

export async function generateMeetingPayPromiseText(
  config: AiConfig,
  prompt: { system: string; user: string },
  timeoutMs: number = PAY_PROMISE_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered('meetings.pay_promise', () =>
      generateText({
        model: chatModel(config),
        system: prompt.system,
        prompt: prompt.user,
        abortSignal: AbortSignal.timeout(timeoutMs),
        maxRetries: 0,
        maxOutputTokens: PAY_PROMISE_MAX_OUTPUT_TOKENS,
      }),
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new PayPromiseModelError(timedOut ? 'timeout' : 'failed');
  }
}
