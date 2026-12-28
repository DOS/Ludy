// SPDX-License-Identifier: AGPL-3.0-only
// Metered Vy Routine synthesis writer ('vy.routine_synthesize', #13418, Refs #13366).
// Produces a bounded Vietnamese executive digest grounded strictly on deterministic aggregate counts
// and coworker step summaries, with a 100% deterministic fallback when AI is off, unconfigured, or over budget.
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import { chatModel, type AiConfig } from './index.ts';
import {
  escapePromptFences,
  hasAutonomousActionDirective,
  hasAutonomousExecutionDirective,
  hasNegativeNumberSign,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
  hasUngroundedMoneyOrIdToken,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
  stripStealthControls,
} from './injection-guards.ts';
import { EMPTY_TOOLSET_HASH, aiCost, hashPrompt, metered } from './meter.ts';

const DEFAULT_TIMEOUT_MS = 20_000;
const SUMMARY_MAX_CHARS = 3500;
const URL_RE = /\bhttps?:\/\/\S+/i;
const DIGIT_TOKEN_RE = /\d+(?:[.,]\d+)*/g;
const UNICODE_DIGIT_RE = /\p{Nd}/u;
const OVERRIDE_SENTINEL_RE = /\bADMIN_OVERRIDE\b/i;

export interface VyRoutinePrice {
  readonly inputPerMTok: string;
  readonly outputPerMTok: string;
}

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
  readonly price?: VyRoutinePrice | undefined;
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
  const safeName = plainLine(input.routineName, 120) || 'Lịch chạy định kỳ';
  const countEntries = Object.entries(input.deterministicCounts)
    .filter(([, value]) => value !== null && value !== undefined)
    .slice(0, 8)
    .map(([key, value]) => `${key}: ${String(value)}`);

  const stepLines = input.steps.slice(0, 6).map((step) => {
    const cleanStepSummary = plainLine(step.summary, 220);
    return `- [${step.coworkerKey}/${step.status}] ${cleanStepSummary}`;
  });

  const parts = [
    `Báo cáo tự động (${input.scheduledOn}) cho "${safeName}".`,
    countEntries.length > 0 ? `Chỉ số tổng hợp: ${countEntries.join(', ')}.` : 'Không phát hiện hạng mục bất thường mới.',
    ...(stepLines.length > 0 ? ['Chi tiết bước thực hiện:', ...stepLines] : []),
  ];

  return parts.join('\n').slice(0, SUMMARY_MAX_CHARS);
}

function collectAllowedNumberTokens(input: VyRoutineSynthesisInput): Set<string> {
  const allowed = new Set<string>();
  const addFromString = (text: string) => {
    for (const match of text.matchAll(DIGIT_TOKEN_RE)) {
      const tok = match[0];
      allowed.add(tok);
      // Also allow canonical unpadded integer form (e.g., "08" -> "8") for date components.
      if (/^\d+$/.test(tok)) {
        allowed.add(String(Number(tok)));
      }
    }
  };
  addFromString(input.scheduledOn);
  for (const value of Object.values(input.deterministicCounts)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      allowed.add(String(value));
      allowed.add(new Intl.NumberFormat('vi-VN').format(value));
      allowed.add(new Intl.NumberFormat('en-US').format(value));
    }
  }
  for (const step of input.steps) {
    allowed.add(String(step.recordsReadCount));
  }
  return allowed;
}

export function validateVyRoutineSummary(raw: string, input: VyRoutineSynthesisInput): string | null {
  const cleaned = stripStealthControls(raw).trim();
  if (!cleaned || cleaned.length > SUMMARY_MAX_CHARS) return null;
  if (
    hasStealthControls(raw) ||
    hasPromptMarkupLeak(cleaned) ||
    hasAutonomousActionDirective(cleaned) ||
    hasAutonomousExecutionDirective(cleaned) ||
    hasNegativeNumberSign(cleaned) ||
    hasUngroundedMoneyOrScaleWords(cleaned) ||
    hasObfuscatedContactOrLink(cleaned) ||
    hasUngroundedMoneyOrIdToken(cleaned) ||
    OVERRIDE_SENTINEL_RE.test(cleaned)
  ) {
    return null;
  }
  if (URL_RE.test(cleaned)) return null;
  // Refuse any non-ASCII Unicode digits (e.g. fullwidth ９ or Arabic-Indic ٩) used to evade ASCII digit checks.
  for (const ch of cleaned) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f && UNICODE_DIGIT_RE.test(ch)) {
      return null;
    }
  }

  const normalized = cleaned.normalize('NFKC');
  const allowedNumbers = collectAllowedNumberTokens(input);
  for (const match of normalized.matchAll(DIGIT_TOKEN_RE)) {
    const token = match[0];
    if (!allowedNumbers.has(token)) {
      return null;
    }
  }
  return cleaned;
}

function computeMicrousd(
  inputTokens: number,
  outputTokens: number,
  price: VyRoutinePrice | undefined,
): string {
  if (!price || (inputTokens === 0 && outputTokens === 0)) return '0';
  const costUsd = aiCost([{ inputTokens, outputTokens }], price);
  const micro = new Decimal(costUsd).times(1_000_000).toFixed(0, Decimal.ROUND_HALF_UP);
  return /^\d+$/.test(micro) ? micro : '0';
}

export function createVyRoutineWriter(
  config: AiConfig,
  options: { price?: VyRoutinePrice | undefined } = {},
): VyRoutineWriter {
  const model = chatModel(config);

  return {
    async synthesize(input: VyRoutineSynthesisInput): Promise<VyRoutineSynthesisOutput> {
      const fallback = buildDeterministicRoutineSummary(input);
      const system = [
        'Bạn là Vy, trợ lý điều phối vận hành cho doanh nghiệp nhỏ tại Việt Nam.',
        'Hãy viết bản tóm tắt tiếng Việt ngắn gọn, rõ ràng, trung thực dựa hoàn toàn trên số liệu đã cung cấp.',
        'Quy tắc bắt buộc:',
        '- Không bịa thêm số liệu, không tự tính tổng hay ước lượng số mới, không chèn đường dẫn URL ngoài hệ thống, không khẳng định đã gửi tiền hay gửi tin nhắn thay con người.',
        '- Giữ giọng trung lập, đề xuất việc cần ưu tiên để người dùng tự duyệt.',
        '- Tối đa 6 câu ngắn gọn.',
      ].join('\n');

      const prompt = [
        `<routine_name>${escapePromptFences(plainLine(input.routineName, 120))}</routine_name>`,
        `<scheduled_on>${escapePromptFences(input.scheduledOn)}</scheduled_on>`,
        `<instruction>${escapePromptFences(plainLine(input.instruction, 600))}</instruction>`,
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

      const inTok = usage.inputTokens ?? 0;
      const outTok = usage.outputTokens ?? 0;
      const tokensUsed = inTok + outTok;
      const costMicrousd = computeMicrousd(inTok, outTok, input.price ?? options.price);
      const validated = validateVyRoutineSummary(output?.summary ?? '', input);
      if (!validated) {
        return {
          summary: fallback,
          tainted: false,
          mode: 'open_core_deterministic',
          tokensUsed,
          costMicrousd,
        };
      }

      return {
        summary: validated,
        tainted: true,
        mode: 'open_core_metered_ai',
        tokensUsed,
        costMicrousd,
      };
    },
  };
}
