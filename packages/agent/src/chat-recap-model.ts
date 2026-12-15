// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of a member's Vy wording the chat recap of published minutes (#8896, ADR-0049): metered under meetings.chat_recap and admitted on projected cost before sending the request.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class ChatRecapModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'CHAT_RECAP_TIMEOUT' : 'CHAT_RECAP_FAILED');
    this.name = 'ChatRecapModelError';
    this.kind = kind;
  }
}

export const CHAT_RECAP_TIMEOUT_MS = 45_000;
const CHAT_RECAP_MAX_OUTPUT_TOKENS = 700;

/** Runs one metered foreground model call for a member's chat recap of published minutes. */
export async function generateMeetingChatRecapText(
  config: AiConfig,
  prompt: { system: string; user: string; expected?: { inputTokens: number; outputTokens: number } | undefined },
  timeoutMs: number = CHAT_RECAP_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered(
      'meetings.chat_recap',
      (sent) => {
        sent();
        return generateText({
          model: chatModel(config),
          system: prompt.system,
          prompt: prompt.user,
          abortSignal: AbortSignal.timeout(timeoutMs),
          maxRetries: 0,
          maxOutputTokens: CHAT_RECAP_MAX_OUTPUT_TOKENS,
        });
      },
      undefined,
      prompt.expected,
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ChatRecapModelError(timedOut ? 'timeout' : 'failed');
  }
}
