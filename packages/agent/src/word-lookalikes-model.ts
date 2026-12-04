// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy suggesting look-alike mishearing tokens in a draft transcript (#6190, slice 2, ADR-0049 stage A):
// metered under `meetings.word_lookalikes` and admitted on projected cost before sending the request.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class WordLookalikesModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'WORD_LOOKALIKES_TIMEOUT' : 'WORD_LOOKALIKES_FAILED');
    this.name = 'WordLookalikesModelError';
    this.kind = kind;
  }
}

export const WORD_LOOKALIKES_TIMEOUT_MS = 30_000;
export const WORD_LOOKALIKES_MAX_OUTPUT_TOKENS = 200;

/** Runs one metered foreground model call for Vy look-alike mishearing suggestions. */
export async function generateMeetingWordLookalikesText(
  config: AiConfig,
  prompt: { system: string; user: string; expected?: { inputTokens: number; outputTokens: number } | undefined },
  timeoutMs: number = WORD_LOOKALIKES_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  const promptBytes = new TextEncoder().encode(prompt.system + prompt.user).length;
  const expected = prompt.expected ?? {
    inputTokens: Math.max(400, Math.ceil(promptBytes / 2)),
    outputTokens: WORD_LOOKALIKES_MAX_OUTPUT_TOKENS,
  };
  try {
    const { text, usage } = await metered(
      'meetings.word_lookalikes',
      (sent) => {
        sent();
        return generateText({
          model: chatModel(config),
          system: prompt.system,
          prompt: prompt.user,
          abortSignal: AbortSignal.timeout(timeoutMs),
          maxRetries: 0,
          maxOutputTokens: WORD_LOOKALIKES_MAX_OUTPUT_TOKENS,
        });
      },
      undefined,
      expected,
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new WordLookalikesModelError(timedOut ? 'timeout' : 'failed');
  }
}
