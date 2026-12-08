// SPDX-License-Identifier: AGPL-3.0-only
// The one model call of the recorder's Vy summarizing a meeting (#2580, M6 part B2, ADR-0049 stage A): a system text and a user text in, the answer text and the
// tokens out, through the AI budget meter (the member's own: the scope carries the run) and the deployment's OpenAI-compatible endpoint. The model is given no tools
// and no output schema: its answer is text that the checks in member-vy/meeting-summary.ts parse and prune. This file is org-level code, so it takes plain strings; the
// kernel's built-in model port hands it the prompt the member-Vy feature built. Nothing here logs the prompt or the answer.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class SummaryModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'SUMMARY_TIMEOUT' : 'SUMMARY_FAILED');
    this.name = 'SummaryModelError';
    this.kind = kind;
  }
}

/** The hard limit of one summary call, in milliseconds: the member waits for it, so it is short (a longer meeting is refused before the call). */
export const SUMMARY_TIMEOUT_MS = 60_000;

/** The most the model may write: the checks cap what is stored, this caps what is paid for (a longer answer is cut and then refused as unusable). */
export const SUMMARY_MAX_OUTPUT_TOKENS = 6000;

export async function generateMeetingSummaryText(
  config: AiConfig,
  prompt: { system: string; user: string },
  timeoutMs: number = SUMMARY_TIMEOUT_MS,
  signal?: AbortSignal,
  // The meter key: the summary's own unless the live notes call it (#7140). Two literal calls below, so the meter-coverage scan still ties each key to this caller.
  feature: 'meetings.summary' | 'meetings.live_summary' = 'meetings.summary',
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
  try {
    // A call cut off at its deadline is still paid for: the provider holds the whole prompt. It is counted at an estimate of that input (a token per 2.5 bytes, the translation's own
    // estimate: Vietnamese text with its marks takes more tokens than the same count of plain letters) and no output, so a timeout never costs the meter nothing (#5816).
    const cutOff = { inputTokens: Math.ceil((Buffer.byteLength(prompt.system, 'utf8') + Buffer.byteLength(prompt.user, 'utf8')) / 2.5), outputTokens: 0 };
    // A signal that is already aborted (the member cancelled before the call, or the run was cut off) never sends the request: nothing was read by the provider, so nothing is settled.
    const request = () => ({ model: chatModel(config), system: prompt.system, prompt: prompt.user, abortSignal, maxRetries: 0, maxOutputTokens: SUMMARY_MAX_OUTPUT_TOKENS });
    const answer =
      feature === 'meetings.live_summary'
        ? metered(
            'meetings.live_summary',
            (sent) => {
              if (!abortSignal.aborted) sent();
              return generateText(request());
            },
            undefined,
            undefined,
            cutOff,
          )
        : metered(
            'meetings.summary',
            (sent) => {
              if (!abortSignal.aborted) sent();
              return generateText(request());
            },
            undefined,
            undefined,
            cutOff,
          );
    const { text, usage } = await answer;
    return { text, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  } catch (error: unknown) {
    // The meter's own refusals (a spent budget, no scope) and nothing else keep their type; every provider failure is a fixed word, never the provider's message.
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const timedOut =
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
      (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
      Boolean(signal?.aborted);
    throw new SummaryModelError(timedOut ? 'timeout' : 'failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
