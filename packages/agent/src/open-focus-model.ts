// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the member's Vy picking which open action items to do first (#8899, ADR-0049 stage A): a system text and a user text in, the answer text and the tokens out, through the AI budget meter
// under its own key (meetings.open_focus, so a pick never cuts off a transcription, a summary, a translation, a question, a brief or a digest, #3029) and the deployment's OpenAI-compatible endpoint. The model is
// given no tools and no output schema, and a cap on how much it may write (the per-call cap of the key): its answer is text that the checks in member-vy/meeting-open-focus.ts parse and prune.
// This file is org-level code, so it takes plain strings; the kernel's built-in model port hands it the prompt the member-Vy feature built. Nothing here logs the prompt or the answer.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, EMPTY_TOOLSET_HASH, hashPrompt, metered } from './meter.ts';

export class OpenFocusModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'OPEN_FOCUS_TIMEOUT' : 'OPEN_FOCUS_FAILED');
    this.name = 'OpenFocusModelError';
    this.kind = kind;
  }
}

/** The hard limit of one pick's call, in milliseconds: the member waits for it, so it is short. */
export const OPEN_FOCUS_TIMEOUT_MS = 30_000;

/** The most the model may write (the per-call cap): five picks with a reason of a dozen words fit well inside it; a longer answer is cut and then refused as unparsable. */
export const OPEN_FOCUS_MAX_OUTPUT_TOKENS = 600;

export async function generateMeetingOpenFocusText(config: AiConfig, prompt: { system: string; user: string }, timeoutMs: number = OPEN_FOCUS_TIMEOUT_MS): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered(
      'meetings.open_focus',
      () =>
        generateText({ model: chatModel(config), system: prompt.system, prompt: prompt.user, abortSignal: AbortSignal.timeout(timeoutMs), maxRetries: 0, maxOutputTokens: OPEN_FOCUS_MAX_OUTPUT_TOKENS }),
      undefined,
      undefined,
      undefined,
      { promptHash: hashPrompt({ system: prompt.system, prompt: prompt.user }), toolsetHash: EMPTY_TOOLSET_HASH },
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    // The meter's own refusals (a spent budget, no scope) and nothing else keep their type; every provider failure is a fixed word, never the provider's message.
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new OpenFocusModelError(timedOut ? 'timeout' : 'failed');
  }
}
