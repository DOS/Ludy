// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's explanation of the quarterly CIT estimate worksheet (#6710): the model call, in a small class of its own (like QuarterSummaryCoworker) so the shared inbox reader's constructor is not touched
// beyond one field. The facts, the prompt and every check of the answer are in cit-estimate.ts; the call goes through the AI budget meter under `finance.cit_estimate_note`, and the caller's own sink (onUsage) sees its tokens.
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { checkCitEstimateNote, citEstimateInstructions, citEstimatePrompt, type CitEstimateFacts, type CitEstimateNoteResult } from './cit-estimate.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import { metered } from './meter.ts';

const zCitEstimateOut = z.object({
  note: z.string().describe('One or two plain sentences saying what the profit before tax of the year to date is, the rate used and why, and the estimated tax it gives, always called an estimate'),
});
export type CitEstimateGenerator = (args: { system: string; prompt: string }) => Promise<{ output: z.infer<typeof zCitEstimateOut> | null; usage?: AiUsage }>;

export class CitEstimateCoworker {
  private readonly generate: CitEstimateGenerator;

  // The generator replaces the model call in tests; by default it goes to the deployment's OpenAI-compatible endpoint, through the AI meter.
  constructor(config: AiConfig, generator?: CitEstimateGenerator) {
    const timeoutMs = config.timeoutMs ?? 60_000;
    this.generate =
      generator ??
      (async ({ system, prompt }) => {
        const { output, usage } = await metered('finance.cit_estimate_note', () =>
          generateText({ model: chatModel(config), output: Output.object({ schema: zCitEstimateOut }), system, prompt, abortSignal: AbortSignal.timeout(timeoutMs), ...(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }) }),
        );
        return { output: output ?? null, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
      });
  }

  /** The note, or why there is none: a text is refused as a whole when it states a figure, rate or date the worksheet does not show, names a quarter, promises, advises or claims a step was done, is not called an estimate,
   * or is longer than two sentences (cit-estimate.ts). onUsage gets the tokens the call used. */
  async note(facts: CitEstimateFacts, onUsage?: (usage: AiUsage) => void): Promise<CitEstimateNoteResult> {
    const { output, usage } = await this.generate({ system: citEstimateInstructions(facts.language), prompt: citEstimatePrompt(facts) });
    if (usage) onUsage?.(usage);
    return checkCitEstimateNote(facts, output);
  }
}
