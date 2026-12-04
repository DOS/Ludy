// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy checking verified customer email replies against published action items (#6299, ADR-0049 stage A):
// a system text and a user text in, the answer text and its token counts out, through the budget meter under its own key (meetings.followup_reply, #3029)
// and the deployment's OpenAI-compatible endpoint. The model is given no tools and no output schema: its answer is text that the checks in
// member-vy/meeting-followup-reply.ts verify against the cited verified reply text. This file is org-level code, so it takes plain strings. Nothing here logs prompts or answers.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class FollowupReplyModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'FOLLOWUP_REPLY_TIMEOUT' : 'FOLLOWUP_REPLY_FAILED');
    this.name = 'FollowupReplyModelError';
    this.kind = kind;
  }
}

/** The hard limit of one run's call, in milliseconds: the recorder waits for it. */
export const FOLLOWUP_REPLY_TIMEOUT_MS = 60_000;

/** Bounded JSON classifying at most 20 action items with short exact quotes. */
const FOLLOWUP_REPLY_MAX_OUTPUT_TOKENS = 900;

export async function generateMeetingFollowupReplyText(
  config: AiConfig,
  prompt: { system: string; user: string },
  timeoutMs: number = FOLLOWUP_REPLY_TIMEOUT_MS,
): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered('meetings.followup_reply', () =>
      generateText({
        model: chatModel(config),
        system: prompt.system,
        prompt: prompt.user,
        abortSignal: AbortSignal.timeout(timeoutMs),
        maxRetries: 0,
        maxOutputTokens: FOLLOWUP_REPLY_MAX_OUTPUT_TOKENS,
      }),
    );
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new FollowupReplyModelError(timedOut ? 'timeout' : 'failed');
  }
}
