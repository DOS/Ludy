// SPDX-License-Identifier: AGPL-3.0-only
// Model adapter for proposing a project kickoff from a note (#9089, Refs #9087): metered under
// 'projects.kickoff_from_note'. Kept outside member-vy/ so member-vy/ stays free of provider SDK and key imports.
import { generateText } from 'ai';
import { chatModel, type AiConfig } from './index.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';

export class KickoffFromNoteModelError extends Error {
  readonly kind: 'timeout' | 'failed';
  constructor(kind: 'timeout' | 'failed') {
    super(kind === 'timeout' ? 'PROPOSAL_TIMEOUT' : 'PROPOSAL_FAILED');
    this.name = 'KickoffFromNoteModelError';
    this.kind = kind;
  }
}

export const KICKOFF_FROM_NOTE_TIMEOUT_MS = 45_000;
export const KICKOFF_FROM_NOTE_MAX_OUTPUT_TOKENS = 2_500;

export type KickoffFromNoteModelResult = { text: string; usage: { inputTokens: number; outputTokens: number } };

async function runMeteredKickoffProposal(
  call: () => Promise<{ text: string; usage: { inputTokens?: number | undefined; outputTokens?: number | undefined } }>,
): Promise<KickoffFromNoteModelResult> {
  try {
    const { text, usage } = await call();
    return {
      text,
      usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
    };
  } catch (error) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) throw error;
    const isTimeout =
      (error instanceof DOMException && error.name === 'TimeoutError') ||
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
    throw new KickoffFromNoteModelError(isTimeout ? 'timeout' : 'failed');
  }
}

export function generateKickoffFromNoteText(
  config: AiConfig,
  prompt: { system: string; user: string },
  timeoutMs: number = KICKOFF_FROM_NOTE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<KickoffFromNoteModelResult> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const abortSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
  return runMeteredKickoffProposal(() =>
    metered('projects.kickoff_from_note', () =>
      generateText({
        model: chatModel(config),
        system: prompt.system,
        prompt: prompt.user,
        abortSignal,
        maxRetries: 0,
        maxOutputTokens: KICKOFF_FROM_NOTE_MAX_OUTPUT_TOKENS,
      }),
    ),
  );
}
