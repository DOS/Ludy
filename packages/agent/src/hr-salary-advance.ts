// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 10B (#6406, S10-2) AI coworker ("Ly"):
// `hr.salary_advance_summary`: pseudonymized (`E1`) explanation of agreed company advance policy vs.
// Labor Code 2019 Art. 101(2) civic-duty ceiling, informational net-pay impact, and multi-run installment schedule.
//
// Enforces AI Law 134/2025/QH15 human oversight and PDPL 91/2025/QH15 privacy:
// - Never sends employee names, emails, IDs, or bank details to a model (`PayrollPromptLeakError`).
// - Validates all model outputs through `injection-guards.ts` and `statedFiguresProblem`.
// - Provides 100% deterministic Vietnamese/English fallbacks when AI is off, rate-limited, or out of budget.
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { money } from '@ludy/l10n-vn';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  escapePromptFences,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
  plainLine,
} from './injection-guards.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks } from './recruiting-coworker.ts';

export const SALARY_ADVANCE_SUBJECT_ALIAS = 'E1';
export const SALARY_ADVANCE_SUMMARY_MAX_CHARS = 800;
export const SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS = 240;

export type HrSalaryAdvanceAiReason =
  | 'ok'
  | 'off'
  | 'budget'
  | 'rate_limited'
  | 'unavailable'
  | 'refused'
  | 'no_data';

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;
const OTHER_ALIAS_RE = /(?<![\p{L}\p{N}])(?:E(?:0|[2-9]|\d{2,6})|[PC]\d{1,6})(?![\p{L}\p{N}])/giu;
const CONTROL_FORMAT_TEST_RE = /[\p{Cc}\p{Cf}]/u;

export interface HrSalaryAdvanceScheduleFact {
  installmentNo: number;
  month: string;
  amount: string;
}

export interface HrSalaryAdvanceSummaryPreviewFacts {
  month: string;
  monthlySalaryBasis: string;
  capPolicyPercent: string;
  capMode: 'reject' | 'warn';
  statutoryMaxAmount: string;
  earnedDays: string;
  standardWorkingDays: string;
  earnedSalaryEstimate: string;
  activeUnOffsetBalance: string;
  requestedAmount: string;
  projectedTotalExposure: string;
  remainingCapHeadroom: string;
  exceedsStatutoryCap: boolean;
  exceedsEarnedWage: boolean;
  blockedByCap: boolean;
  payrollRunLocked: boolean;
  estimatedGross: string;
  estimatedNetBeforeAdvance: string;
  estimatedNetAfterFirstInstallment: string;
  firstInstallmentAmount: string;
  netBelowZero: boolean;
  installmentSchedule: readonly HrSalaryAdvanceScheduleFact[];
}

export interface HrSalaryAdvanceSummaryInput {
  language: 'vi' | 'en';
  pseudonym: 'E1';
  capBasisKind: 'agreed_policy' | 'statutory_civic_duty';
  advanceReasonKind: 'general' | 'civic_duty';
  preview: HrSalaryAdvanceSummaryPreviewFacts;
}

export interface HrSalaryAdvanceSummaryOutcome {
  ai: { ok: true } | { ok: false; reason: Exclude<HrSalaryAdvanceAiReason, 'ok'> };
  summary: string | null;
  highlights: string[];
  deterministicSummary: string;
  deterministicHighlights: string[];
  usage?: AiUsage;
}

const zSalaryAdvanceSummaryAiOut = z.object({
  summary: z.string().min(1).max(SALARY_ADVANCE_SUMMARY_MAX_CHARS),
  highlights: z.array(z.string().min(1).max(SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS)).min(1).max(4),
});
export type HrSalaryAdvanceSummaryAiOut = z.infer<typeof zSalaryAdvanceSummaryAiOut>;

export type HrSalaryAdvanceSummaryGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrSalaryAdvanceSummaryAiOut | null; usage?: AiUsage }>;

export interface SummarizeSalaryAdvanceOptions {
  generate?: HrSalaryAdvanceSummaryGenerator | null;
  forbidden?: readonly string[];
  aiDisabledReason?: Exclude<HrSalaryAdvanceAiReason, 'ok' | 'refused' | 'no_data'>;
  onUsage?: (usage: AiUsage) => void;
}

function formatGroupedMoney(raw: string): string {
  const d = money(raw).toDecimalPlaces(2);
  const fixed = d.isInteger() ? d.toFixed(0) : d.toFixed();
  const [intPart = '0', fracPart] = fixed.split('.');
  const neg = intPart.startsWith('-');
  const digits = neg ? intPart.slice(1) : intPart;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}${fracPart ? `.${fracPart}` : ''}`;
}

function formatMonthHuman(month: string): string {
  const [y, m] = month.split('-');
  return y && m ? `${m}/${y}` : month;
}

function classifyProviderCatch(
  error: unknown,
): Exclude<HrSalaryAdvanceAiReason, 'ok' | 'off' | 'refused' | 'no_data'> | null {
  if (error instanceof AiBudgetExhaustedError) {
    return 'budget';
  }
  const info = classifyAiError(error);
  if (
    info.kind === 'rate_limit' ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  ) {
    return 'rate_limited';
  }
  if (info.kind !== 'unknown' || NoObjectGeneratedError.isInstance(error)) {
    return 'unavailable';
  }
  return null;
}

export function buildDeterministicSalaryAdvanceSummary(input: HrSalaryAdvanceSummaryInput): {
  summary: string;
  highlights: string[];
} {
  const p = input.preview;
  const lang = input.language;
  const basisFmt = formatGroupedMoney(p.monthlySalaryBasis);
  const maxFmt = formatGroupedMoney(p.statutoryMaxAmount);
  const activeFmt = formatGroupedMoney(p.activeUnOffsetBalance);
  const reqFmt = formatGroupedMoney(p.requestedAmount);
  const projFmt = formatGroupedMoney(p.projectedTotalExposure);
  const headroomFmt = formatGroupedMoney(p.remainingCapHeadroom);
  const earnedFmt = formatGroupedMoney(p.earnedSalaryEstimate);
  const netBeforeFmt = formatGroupedMoney(p.estimatedNetBeforeAdvance);
  const netAfterFmt = formatGroupedMoney(p.estimatedNetAfterFirstInstallment);
  const firstInstFmt = formatGroupedMoney(p.firstInstallmentAmount);
  const count = Math.max(1, p.installmentSchedule.length);
  const monthLabel = formatMonthHuman(p.month);

  if (lang === 'en') {
    const capBasisText =
      input.capBasisKind === 'statutory_civic_duty'
        ? `Under Vietnam Labor Code 2019 Art. 101(2) for civic-duty leave, the statutory ceiling is ${p.capPolicyPercent}% of monthly salary (${maxFmt} VND on ${basisFmt} VND basis).`
        : `Under Vietnam Labor Code 2019 Art. 101(1) agreed terms, the company policy limit is ${p.capPolicyPercent}% of monthly salary (${maxFmt} VND on ${basisFmt} VND basis, mode: ${p.capMode}).`;
    const statusText = p.blockedByCap
      ? `Total exposure of ${projFmt} VND (existing ${activeFmt} VND + requested ${reqFmt} VND) exceeds the ${maxFmt} VND limit and is blocked.`
      : p.exceedsStatutoryCap
        ? `Total exposure of ${projFmt} VND exceeds the ${maxFmt} VND limit and carries a policy warning for manager review.`
        : `Total exposure of ${projFmt} VND stays within the ${maxFmt} VND limit (remaining headroom before request: ${headroomFmt} VND).`;
    const netText =
      money(p.requestedAmount).greaterThan(0)
        ? `Informational preview for ${monthLabel}: ${count} installment(s), first deduction ${firstInstFmt} VND, estimated net pay ${netBeforeFmt} VND -> ${netAfterFmt} VND.`
        : `Informational earned-day estimate: ${p.earnedDays}/${p.standardWorkingDays} days (${earnedFmt} VND), baseline net pay ${netBeforeFmt} VND.`;
    return {
      summary: plainLine(`${capBasisText} ${statusText} ${netText}`, SALARY_ADVANCE_SUMMARY_MAX_CHARS),
      highlights: [
        plainLine(`${input.capBasisKind === 'statutory_civic_duty' ? 'Art. 101(2) ceiling' : 'Agreed policy limit'}: ${maxFmt} VND (${p.capPolicyPercent}%)`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
        plainLine(`Un-offset active + request: ${activeFmt} + ${reqFmt} = ${projFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
        plainLine(`Informational earned wage (${p.earnedDays}/${p.standardWorkingDays} days): ${earnedFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
        plainLine(`Informational net impact (${count} runs): ${netBeforeFmt} -> ${netAfterFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
      ],
    };
  }

  const capModeVi = p.capMode === 'reject' ? 'từ chối' : 'cảnh báo';
  const capBasisText =
    input.capBasisKind === 'statutory_civic_duty'
      ? `Theo Điều 101(2) BLLĐ 2019 (nghỉ thực hiện nghĩa vụ công dân), trần tạm ứng là ${p.capPolicyPercent}% lương tháng (${maxFmt} VND trên cơ sở ${basisFmt} VND).`
      : `Theo thỏa thuận nội bộ tại Điều 101(1) BLLĐ 2019, hạn mức chính sách công ty là ${p.capPolicyPercent}% lương tháng (${maxFmt} VND trên cơ sở ${basisFmt} VND, chế độ ${capModeVi}).`;
  const statusText = p.blockedByCap
    ? `Tổng dư dự kiến ${projFmt} VND (đang chờ/đã ứng ${activeFmt} VND + đề nghị ${reqFmt} VND) vượt mức ${maxFmt} VND nên bị chặn.`
    : p.exceedsStatutoryCap
      ? `Tổng dư dự kiến ${projFmt} VND vượt mức ${maxFmt} VND và sẽ gắn cảnh báo để quản lý xem xét.`
      : `Tổng dư dự kiến ${projFmt} VND nằm trong mức ${maxFmt} VND (dư khả dụng trước đơn: ${headroomFmt} VND).`;
  const netText = money(p.requestedAmount).greaterThan(0)
    ? `Ước tính tham khảo tháng ${monthLabel}: chia ${count} kỳ, kỳ đầu khấu trừ ${firstInstFmt} VND, thực nhận ước tính ${netBeforeFmt} VND -> ${netAfterFmt} VND.`
    : `Ước tính tham khảo theo ngày công: ${p.earnedDays}/${p.standardWorkingDays} ngày (${earnedFmt} VND), thực nhận gốc ${netBeforeFmt} VND.`;

  return {
    summary: plainLine(`${capBasisText} ${statusText} ${netText}`, SALARY_ADVANCE_SUMMARY_MAX_CHARS),
    highlights: [
      plainLine(`${input.capBasisKind === 'statutory_civic_duty' ? 'Trần Điều 101(2)' : 'Chính sách thỏa thuận'}: ${maxFmt} VND (${p.capPolicyPercent}%)`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
      plainLine(`Dư chưa khấu trừ + đề nghị: ${activeFmt} + ${reqFmt} = ${projFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
      plainLine(`Tham khảo công đã làm (${p.earnedDays}/${p.standardWorkingDays} ngày): ${earnedFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
      plainLine(`Tham khảo thực nhận (${count} kỳ): ${netBeforeFmt} -> ${netAfterFmt} VND`, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS),
    ],
  };
}

function collectAllowedFacts(input: HrSalaryAdvanceSummaryInput): string[] {
  const p = input.preview;
  const rawAmounts = [
    p.monthlySalaryBasis,
    p.statutoryMaxAmount,
    p.earnedSalaryEstimate,
    p.activeUnOffsetBalance,
    p.requestedAmount,
    p.projectedTotalExposure,
    p.remainingCapHeadroom,
    p.estimatedGross,
    p.estimatedNetBeforeAdvance,
    p.estimatedNetAfterFirstInstallment,
    p.firstInstallmentAmount,
    ...p.installmentSchedule.map((s) => s.amount),
  ];
  const dayAndPercentAmounts = [
    p.capPolicyPercent,
    p.earnedDays,
    p.standardWorkingDays,
  ];
  const allNumeric = [...rawAmounts, ...dayAndPercentAmounts];
  const formattedNumeric = allNumeric.map((v) => formatGroupedMoney(v));
  const formattedMoney = rawAmounts.map((v) => formatGroupedMoney(v));
  const formattedCapPercent = formatGroupedMoney(p.capPolicyPercent);
  return [
    JSON.stringify(input),
    ...allNumeric,
    ...formattedNumeric,
    ...rawAmounts.map((v) => `${v}vnd`),
    ...formattedMoney.map((v) => `${v}vnd`),
    ...rawAmounts.map((v) => `${v} VND`),
    ...formattedMoney.map((v) => `${v} VND`),
    `${p.capPolicyPercent}%`,
    `${formattedCapPercent}%`,
    p.month,
    formatMonthHuman(p.month),
    ...p.installmentSchedule.flatMap((s) => [s.month, formatMonthHuman(s.month), String(s.installmentNo)]),
    String(Math.max(1, p.installmentSchedule.length)),
    '101',
    '2019',
    '1',
    '2',
  ];
}

function validateAiOutput(
  output: HrSalaryAdvanceSummaryAiOut | null | undefined,
  allowedFacts: readonly string[],
  forbidden: readonly string[],
): { summary: string; highlights: string[] } | null {
  if (!output || typeof output !== 'object') return null;
  const rawTexts = [output.summary, ...(output.highlights ?? [])];
  for (const text of rawTexts) {
    if (
      typeof text !== 'string' ||
      CONTROL_FORMAT_TEST_RE.test(text) ||
      hasStealthControls(text) ||
      hasInvisibleFormat(text) ||
      hasPromptMarkupLeak(text) ||
      hasAutonomousActionDirective(text) ||
      hasMarkdownNoise(text) ||
      hasObfuscatedContactOrLink(text, []) ||
      OTHER_ALIAS_RE.test(text) ||
      findForbiddenLeaks(text, forbidden).length > 0 ||
      statedFiguresProblem(text, allowedFacts) !== null
    ) {
      return null;
    }
  }
  const summary = plainLine(output.summary, SALARY_ADVANCE_SUMMARY_MAX_CHARS);
  const highlights = output.highlights
    .map((h) => plainLine(h, SALARY_ADVANCE_HIGHLIGHT_MAX_CHARS))
    .filter((h) => h.length > 0);
  if (!summary || highlights.length === 0) return null;
  return { summary, highlights };
}

export function createHrSalaryAdvanceSummaryGenerator(config: AiConfig): HrSalaryAdvanceSummaryGenerator {
  const timeoutMs = config.timeoutMs ?? 25_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.salary_advance_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zSalaryAdvanceSummaryAiOut }),
        system,
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...retries,
      }),
    );
    return {
      output: output ?? null,
      usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
    };
  };
}

export async function summarizeSalaryAdvanceWithLy(
  input: HrSalaryAdvanceSummaryInput,
  options: SummarizeSalaryAdvanceOptions = {},
): Promise<HrSalaryAdvanceSummaryOutcome> {
  const forbidden = options.forbidden ?? [];
  const inputJson = JSON.stringify(input);
  const leaked = findForbiddenLeaks(inputJson, forbidden);
  if (leaked.length > 0) {
    throw new PayrollPromptLeakError();
  }

  const deterministic = buildDeterministicSalaryAdvanceSummary(input);
  if (options.aiDisabledReason) {
    return {
      ai: { ok: false, reason: options.aiDisabledReason },
      summary: null,
      highlights: [],
      deterministicSummary: deterministic.summary,
      deterministicHighlights: deterministic.highlights,
    };
  }
  if (!options.generate) {
    return {
      ai: { ok: false, reason: 'off' },
      summary: null,
      highlights: [],
      deterministicSummary: deterministic.summary,
      deterministicHighlights: deterministic.highlights,
    };
  }

  if (money(input.preview.monthlySalaryBasis).lessThanOrEqualTo(0) && money(input.preview.requestedAmount).lessThanOrEqualTo(0)) {
    return {
      ai: { ok: false, reason: 'no_data' },
      summary: null,
      highlights: [],
      deterministicSummary: deterministic.summary,
      deterministicHighlights: deterministic.highlights,
    };
  }

  const system = [
    `You are Ly, the HR coworker explaining a salary advance preview in ${LANGUAGE[input.language]}.`,
    'You have zero tools and zero approval power: the employee reviews your informational note before submitting, and human managers approve.',
    'Subject alias is E1. Never invent names, links, scaled number words (million, trieu, nghin), or numbers not in the provided facts.',
    'Distinguish clearly: ordinary advances follow agreed company policy under Vietnam Labor Code 2019 Art. 101(1), while qualifying civic-duty leave follows Art. 101(2) up to 100% (1 month).',
    'Earned-days and net-pay figures are strictly informational only.',
  ].join(' ');
  const prompt = [
    'Explain this pseudonymized salary advance preview in plain text without markdown:',
    '[UNTRUSTED_SALARY_ADVANCE_FACTS]',
    escapePromptFences(inputJson),
    '[/UNTRUSTED_SALARY_ADVANCE_FACTS]',
  ].join('\n');

  try {
    const res = await options.generate({ system, prompt });
    if (res.usage) options.onUsage?.(res.usage);
    const verified = validateAiOutput(res.output, collectAllowedFacts(input), forbidden);
    if (!verified) {
      return {
        ai: { ok: false, reason: 'refused' },
        summary: null,
        highlights: [],
        deterministicSummary: deterministic.summary,
        deterministicHighlights: deterministic.highlights,
        ...(res.usage ? { usage: res.usage } : {}),
      };
    }
    return {
      ai: { ok: true },
      summary: verified.summary,
      highlights: verified.highlights,
      deterministicSummary: deterministic.summary,
      deterministicHighlights: deterministic.highlights,
      ...(res.usage ? { usage: res.usage } : {}),
    };
  } catch (error: unknown) {
    const reason = classifyProviderCatch(error);
    if (!reason) throw error;
    return {
      ai: { ok: false, reason },
      summary: null,
      highlights: [],
      deterministicSummary: deterministic.summary,
      deterministicHighlights: deterministic.highlights,
    };
  }
}
