// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy pointing at the lines of the published minutes an outsider should probably not read (#9049, ADR-0049): metered under meetings.share_check and admitted on projected cost before
// sending the request. The answer is a short list of numbers and categories, so the output cap is small.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class ShareCheckModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'SHARE_CHECK_TIMEOUT' : 'SHARE_CHECK_FAILED');
    this.name = 'ShareCheckModelError';
    this.kind = kind;
  }
}

export const SHARE_CHECK_TIMEOUT_MS = 45_000;
const SHARE_CHECK_MAX_OUTPUT_TOKENS = 300;

/** Runs one metered foreground model call for the recorder's check of published minutes before they are shared. */
export async function generateMeetingShareCheckText(
  config: AiConfig,
  prompt: { system: string; user: string; expected?: { inputTokens: number; outputTokens: number } | undefined },
  timeoutMs: number = SHARE_CHECK_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered(
      'meetings.share_check',
      (sent) => {
        sent();
        return generateText({
          model: chatModel(config),
          system: prompt.system,
          prompt: prompt.user,
          abortSignal: AbortSignal.timeout(timeoutMs),
          maxRetries: 0,
          maxOutputTokens: SHARE_CHECK_MAX_OUTPUT_TOKENS,
        });
      },
      undefined,
      prompt.expected,
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ShareCheckModelError(timedOut ? 'timeout' : 'failed');
  }
}
