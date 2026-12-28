// SPDX-License-Identifier: AGPL-3.0-only
// Metered Vy Routine synthesis writer ('vy.routine_synthesize', #13418, Refs #13366).
// Produces a bounded Vietnamese executive digest grounded strictly on deterministic aggregate counts
// and coworker step summaries, with a 100% deterministic fallback when AI is off, unconfigured, or over budget.
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { chatModel, type AiConfig } from './index.ts';
import {
  escapePromptFences,
  hasAutonomousExecutionDirective,
  hasPromptMarkupLeak,
  hasStealthControls,
  plainLine,
  stripStealthControls,
} from './injection-guards.ts';
import { EMPTY_TOOLSET_HASH, hashPrompt, metered } from './meter.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
const SUMMARY_MAX_CHARS = 3500;
const URL_RE = /\bhttps?:\/\/\S+/i;

export interface VyRoutineSynthesisStepFact {
  readonly stepKey: string;
  readonly coworkerKey: string;
  readonly domainRead: string;
  readonly status: 'completed' | 'skipped_unhired' | 'failed';
  readonly recordsReadCount: number;
  readonly summary: string;
}

export interface VyRoutineSynthesisInput {
  readonly routineName: string;
  readonly starterKind: string | null;
  readonly instruction: string;
  readonly scheduledOn: string;
  readonly deterministicCounts: Record<string, number | string | boolean | null>;
  readonly steps: readonly VyRoutineSynthesisStepFact[];
}

export interface VyRoutineSynthesisOutput {
  readonly summary: string;
  readonly tainted: boolean;
  readonly mode: 'open_core_metered_ai' | 'open_core_deterministic';
  readonly tokensUsed: number;
  readonly costMicrousd: string;
}

export interface VyRoutineWriter {
  synthesize(input: VyRoutineSynthesisInput): Promise<VyRoutineSynthesisOutput>;
}

const zRoutineSynthesisOut = z.object({
  summary: z.string().min(1).max(SUMMARY_MAX_CHARS),
});

export function buildDeterministicRoutineSummary(input: VyRoutineSynthesisInput): string {
  const safeName = plainLine(input.routineName).slice(0, 120) || 'Lịch chạy định kỳ';
  const countEntries = Object.entries(input.deterministicCounts)
    .filter(([, value]) => value !== null && value !== undefined)
    .slice(0, 8)
    .map(([key, value]) => `${key}: ${String(value)}`);

  const stepLines = input.steps.slice(0, 6).map((step) => {
    const cleanStepSummary = plainLine(step.summary).slice(0, 220);
    return `- [${step.coworkerKey}/${step.status}] ${cleanStepSummary}`;
  });

  const parts = [
    `Báo cáo tự động (${input.scheduledOn}) cho "${safeName}".`,
    countEntries.length > 0 ? `Chỉ số tổng hợp: ${countEntries.join(', ')}.` : 'Không phát hiện hạng mục bất thường mới.',
    ...(stepLines.length > 0 ? ['Chi tiết bước thực hiện:', ...stepLines] : []),
  ];

  return parts.join('\n').slice(0, SUMMARY_MAX_CHARS);
}

function validateSynthesizedSummary(raw: string): string | null {
  const cleaned = stripStealthControls(raw).trim();
  if (!cleaned || cleaned.length > SUMMARY_MAX_CHARS) return null;
  if (hasStealthControls(raw) || hasPromptMarkupLeak(cleaned) || hasAutonomousExecutionDirective(cleaned)) {
    return null;
  }
  if (URL_RE.test(cleaned)) return null;
  return cleaned;
}

export function createVyRoutineWriter(config: AiConfig): VyRoutineWriter {
  const model = chatModel(config);

  return {
    async synthesize(input: VyRoutineSynthesisInput): Promise<VyRoutineSynthesisOutput> {
      const fallback = buildDeterministicRoutineSummary(input);
      const system = [
        'Bạn là Vy, trợ lý điều phối vận hành cho doanh nghiệp nhỏ tại Việt Nam.',
        'Hãy viết bản tóm tắt tiếng Việt ngắn gọn, rõ ràng, trung thực dựa hoàn toàn trên số liệu đã cung cấp.',
        'Quy tắc bắt buộc:',
        '- Không bịa thêm số liệu, không chèn đường dẫn URL ngoài hệ thống, không khẳng định đã gửi tiền hay gửi tin nhắn thay con người.',
        '- Giữ giọng trung lập, đề xuất việc cần ưu tiên để người dùng tự duyệt.',
        '- Tối đa 6 câu ngắn gọn.',
      ].join('\n');

      const prompt = [
        `<routine_name>${escapePromptFences(plainLine(input.routineName).slice(0, 120))}</routine_name>`,
        `<scheduled_on>${escapePromptFences(input.scheduledOn)}</scheduled_on>`,
        `<instruction>${escapePromptFences(plainLine(input.instruction).slice(0, 600))}</instruction>`,
        `<deterministic_counts>${escapePromptFences(JSON.stringify(input.deterministicCounts))}</deterministic_counts>`,
        `<steps>${escapePromptFences(JSON.stringify(input.steps))}</steps>`,
      ].join('\n');

      const { output, usage } = await metered(
        'vy.routine_synthesize',
        () =>
          generateText({
            model,
            system,
            prompt,
            output: Output.object({ schema: zRoutineSynthesisOut }),
            maxOutputTokens: 450,
            abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
          }),
        undefined,
        undefined,
        undefined,
        {
          promptHash: hashPrompt({ system, prompt }),
          toolsetHash: EMPTY_TOOLSET_HASH,
        },
      );

      const tokensUsed = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
      const validated = validateSynthesizedSummary(output?.summary ?? '');
      if (!validated) {
        return {
          summary: fallback,
          tainted: false,
          mode: 'open_core_deterministic',
          tokensUsed,
          costMicrousd: '0',
        };
      }

      return {
        summary: validated,
        tainted: true,
        mode: 'open_core_metered_ai',
        tokensUsed,
        costMicrousd: '0',
      };
    },
  };
}
