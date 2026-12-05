// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy guessing generic speaker labels in a draft transcript (#6565 Slice 2, ADR-0049 stage A):
// metered under `meetings.speaker_guess` and admitted on projected cost before sending the request.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class SpeakerGuessModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'SPEAKER_GUESS_TIMEOUT' : 'SPEAKER_GUESS_FAILED');
    this.name = 'SpeakerGuessModelError';
    this.kind = kind;
  }
}

export const SPEAKER_GUESS_TIMEOUT_MS = 30_000;
export const SPEAKER_GUESS_MAX_OUTPUT_TOKENS = 500;

/** Runs one metered foreground model call for Vy guest-aware speaker guessing. */
export async function generateMeetingSpeakerGuessText(
  config: AiConfig,
  prompt: { system: string; user: string; expected?: { inputTokens: number; outputTokens: number } | undefined },
  timeoutMs: number = SPEAKER_GUESS_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  const controller = signal ? new AbortController() : null;
  const onAbort = () => controller?.abort(signal?.reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (controller && signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else {
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), timeoutMs);
    }
  }
  const abortSignal = controller ? controller.signal : AbortSignal.timeout(timeoutMs);
  const promptBytes = new TextEncoder().encode(prompt.system + prompt.user).length;
  const expected = prompt.expected ?? {
    inputTokens: Math.max(400, Math.ceil(promptBytes / 2)),
    outputTokens: SPEAKER_GUESS_MAX_OUTPUT_TOKENS,
  };
  try {
    const { text, usage } = await metered(
      'meetings.speaker_guess',
      (sent) => {
        if (!abortSignal.aborted) sent();
        return generateText({
          model: chatModel(config),
          system: prompt.system,
          prompt: prompt.user,
          abortSignal,
          maxRetries: 0,
          maxOutputTokens: SPEAKER_GUESS_MAX_OUTPUT_TOKENS,
        });
      },
      undefined,
      expected,
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut =
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
      (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
      Boolean(signal?.aborted);
    throw new SpeakerGuessModelError(timedOut ? 'timeout' : 'failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
