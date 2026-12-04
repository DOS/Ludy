// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of Vy checking a draft quote against published meeting minutes before sending (#6337, Proposal 3 on #932):
// metered under `meetings.quote_check` and admitted on projected cost before sending the request.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class QuoteCheckModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'QUOTE_CHECK_TIMEOUT' : 'QUOTE_CHECK_FAILED');
    this.name = 'QuoteCheckModelError';
    this.kind = kind;
  }
}

export const QUOTE_CHECK_TIMEOUT_MS = 60_000;
export const QUOTE_CHECK_MAX_OUTPUT_TOKENS = 600;

/** Runs one metered foreground model call for Vy checking a draft quote against meeting minutes. */
export async function generateMeetingQuoteCheckText(
  config: AiConfig,
  prompt: { system: string; user: string; expected?: { inputTokens: number; outputTokens: number } | undefined },
  timeoutMs: number = QUOTE_CHECK_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  const promptBytes = new TextEncoder().encode(prompt.system + prompt.user).length;
  const expected = prompt.expected ?? {
    inputTokens: Math.max(400, Math.ceil(promptBytes / 2)),
    outputTokens: QUOTE_CHECK_MAX_OUTPUT_TOKENS,
  };
  try {
    const { text, usage } = await metered(
      'meetings.quote_check',
      (sent) => {
        sent();
        return generateText({
          model: chatModel(config),
          system: prompt.system,
          prompt: prompt.user,
          abortSignal: AbortSignal.timeout(timeoutMs),
          maxRetries: 0,
          maxOutputTokens: QUOTE_CHECK_MAX_OUTPUT_TOKENS,
        });
      },
      undefined,
      expected,
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new QuoteCheckModelError(timedOut ? 'timeout' : 'failed');
  }
}
