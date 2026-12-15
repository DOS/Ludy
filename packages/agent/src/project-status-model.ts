// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the member's Vy writing the status of one project from its meetings (#9051, ADR-0049 stage A): a system text and a user text in, the answer text and the tokens out, through the AI budget meter
// under its own key (meetings.project_status, so a status never cuts off a transcription, a summary, a translation, a question, a brief, a digest, an open focus or a customer roll-up, #3029) and the deployment's OpenAI-compatible endpoint. The model is
// given no tools and no output schema, and a cap on how much it may write (the per-call cap of the key): its answer is text that the checks in member-vy/meeting-project-status.ts parse and prune.
// This file is org-level code, so it takes plain strings; the kernel's built-in model port hands it the prompt the member-Vy feature built. Nothing here logs the prompt or the answer.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, EMPTY_TOOLSET_HASH, hashPrompt, metered } from './meter.ts';

export class ProjectStatusModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'PROJECT_STATUS_TIMEOUT' : 'PROJECT_STATUS_FAILED');
    this.name = 'ProjectStatusModelError';
    this.kind = kind;
  }
}

/** The hard limit of one roll-up's call, in milliseconds: the member waits for it, so it is short. */
export const PROJECT_STATUS_TIMEOUT_MS = 30_000;

/** The most the model may write (the per-call cap): six themes of one short sentence each and their citations fit well inside it; a longer answer is cut and then refused as unparsable. */
export const PROJECT_STATUS_MAX_OUTPUT_TOKENS = 800;

export async function generateMeetingProjectStatusText(config: AiConfig, prompt: { system: string; user: string }, timeoutMs: number = PROJECT_STATUS_TIMEOUT_MS): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number } }> {
  try {
    const { text, usage } = await metered(
      'meetings.project_status',
      () =>
        generateText({ model: chatModel(config), system: prompt.system, prompt: prompt.user, abortSignal: AbortSignal.timeout(timeoutMs), maxRetries: 0, maxOutputTokens: PROJECT_STATUS_MAX_OUTPUT_TOKENS }),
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
    throw new ProjectStatusModelError(timedOut ? 'timeout' : 'failed');
  }
}
