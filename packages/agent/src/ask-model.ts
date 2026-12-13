// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the member's Vy answering a question across meetings (meetings integrations A3, #3161, ADR-0049 stage A): a system text and a user text in, the answer text and the
// tokens out, through the AI budget meter under its own key (meetings.ask, so a question never cuts off a transcription, a summary, a translation or live notes, #3029) and the deployment's
// OpenAI-compatible endpoint. The model is given no tools and no output schema: its answer is text that the checks in member-vy/meeting-ask.ts parse and prune.
// This file is org-level code, so it takes plain strings; the kernel's built-in model port hands it the prompt the member-Vy feature built. Nothing here logs the prompt or the answer.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, EMPTY_TOOLSET_HASH, hashPrompt, metered } from './meter.ts';

export class AskModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'ASK_TIMEOUT' : 'ASK_FAILED');
    this.name = 'AskModelError';
    this.kind = kind;
  }
}

/** The hard limit of one question's call, in milliseconds: the member waits for it, so it is short. */
export const ASK_TIMEOUT_MS = 45_000;

/** The most the model may write: six short sentences with their line numbers fit well inside it; a longer answer is cut and then refused as unparsable. */
export const ASK_MAX_OUTPUT_TOKENS = 1_500;

export async function generateMeetingAskText(config: AiConfig, prompt: { system: string; user: string }, timeoutMs: number = ASK_TIMEOUT_MS): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered(
      'meetings.ask',
      () =>
        generateText({ model: chatModel(config), system: prompt.system, prompt: prompt.user, abortSignal: AbortSignal.timeout(timeoutMs), maxRetries: 0, maxOutputTokens: ASK_MAX_OUTPUT_TOKENS }),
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
    throw new AskModelError(timedOut ? 'timeout' : 'failed');
  }
}
