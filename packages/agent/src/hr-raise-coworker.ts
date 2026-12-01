// SPDX-License-Identifier: AGPL-3.0-only
// Stage 8C Payroll Raise & Allowance Impact Coworker ("Ly", `hr.raise_impact_summary`, #5424).
//
// Reads ONLY aggregated raise simulation totals, PIT-exempt vs taxable recurring allowance totals,
// and randomized `D1..Dn` department deltas. Zero employee names, IDs, emails, CCCD, individual salaries,
// or custom allowance labels ever enter the prompt. Enforced via `promptLeaks` -> `PayrollPromptLeakError`.
// Output is tainted advisory data only (human approves before any salary record changes) and falls back
// 100% deterministically when AI is off, out of budget, rate-limited, unavailable, or refused.
import { randomInt } from 'node:crypto';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasUngroundedMoneyOrScaleWords,
  plainLine,
} from './injection-guards.ts';
import { AiBudgetExhaustedError, AiMeterMissingError, metered } from './meter.ts';
import { amountText, statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError, promptLeaks } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { hasAddress } from './reminder.ts';

export const RAISE_IMPACT_SUMMARY_MAX = 360;
export const RAISE_IMPACT_HIGHLIGHT_MAX = 220;
export const RAISE_IMPACT_HIGHLIGHTS_MAX = 5;
export const RAISE_IMPACT_DEPT_ALIASES_MAX = 30;

export type HrRaiseImpactAiReason = 'ok' | 'off' | 'budget' | 'rate_limited' | 'refused' | 'unavailable';

export interface RaiseImpactTotals {
  employeeCount: number;
  raisedCount: number;
  currentBaseWage: string;
  proposedBaseWage: string;
  deltaBaseWage: string;
  recurringAllowanceTotal: string;
  recurringAllowanceExempt: string;
  recurringAllowanceTaxable: string;
  currentEmployerInsurance: string;
  proposedEmployerInsurance: string;
  deltaEmployerInsurance: string;
  currentPit: string;
  proposedPit: string;
  deltaPit: string;
  currentNet: string;
  proposedNet: string;
  deltaNet: string;
  currentEmployerCost: string;
  proposedEmployerCost: string;
  deltaEmployerCost: string;
  annualizedDeltaEmployerCost: string;
}

export interface RaiseImpactDepartmentMetric {
  departmentKey: string;
  departmentName: string;
  employeeCount: number;
  raisedCount: number;
  deltaBaseWage: string;
  deltaEmployerCost: string;
  annualizedDeltaEmployerCost: string;
}

export interface RaiseImpactSummaryInput {
  month: string;
  language: 'vi' | 'en';
  totals: RaiseImpactTotals;
  allowanceCapExceededCount: number;
  departments: readonly RaiseImpactDepartmentMetric[];
  /** Server-only leak-guard list (employee names/IDs/emails, custom allowance labels, entity name); never sent to the model. */
  forbiddenTerms?: readonly string[];
}

export interface RaiseImpactSummaryResult {
  tainted: true;
  summary: string;
  highlights: string[];
  ai: {
    ok: boolean;
    reason: HrRaiseImpactAiReason;
  };
}

const zRaiseImpactAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 2 plain-text advisory sentences summarizing payroll raise & PIT-split allowance impact (<= ${RAISE_IMPACT_SUMMARY_MAX} chars, no markdown, no invented numbers)`,
    ),
  highlights: z
    .array(z.string())
    .min(1)
    .max(RAISE_IMPACT_HIGHLIGHTS_MAX)
    .describe(
      `3 to ${RAISE_IMPACT_HIGHLIGHTS_MAX} concise plain-text points covering monthly/annual employer cost delta, net take-home & PIT/insurance impact, PIT-exempt vs taxable recurring allowances, and D1..Dn department impact`,
    ),
});
export type RaiseImpactAiOutput = z.infer<typeof zRaiseImpactAiOut>;

export type RaiseImpactGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: RaiseImpactAiOutput | null; usage?: AiUsage }>;

export interface GenerateRaiseImpactOptions {
  generate?: RaiseImpactGenerator | null;
  aiDisabledReason?: Exclude<HrRaiseImpactAiReason, 'ok' | 'refused'>;
  onUsage?: (usage: AiUsage) => void;
}

const DEPT_ALIAS_TOKEN = /(?<![\p{L}\p{N}])D\d+(?![\p{L}\p{N}])/giu;
const stripDeptAliases = (value: string): string => value.normalize('NFKC').replace(DEPT_ALIAS_TOKEN, ' ');

function restoreDeptAliases(text: string, namesByAlias: ReadonlyMap<string, string>): string {
  return text.normalize('NFKC').replace(DEPT_ALIAS_TOKEN, (alias) => namesByAlias.get(alias.toUpperCase()) ?? alias);
}

function hasUnissuedDeptAlias(text: string, issued: ReadonlyMap<string, string>): boolean {
  for (const match of text.normalize('NFKC').matchAll(DEPT_ALIAS_TOKEN)) {
    if (!issued.has(match[0].toUpperCase())) return true;
  }
  return false;
}

function normalizeSentence(s: string, maxLen: number): string {
  return plainLine(s.replace(/\u2014/g, '-'), maxLen);
}

const FORBIDDEN_ACTION_RE =
  /(?:^|[^\p{L}\p{N}])(?:đã\s+(?:duyệt|áp\s+dụng|chốt|chi\s+trả|chuyển\s+khoản|chuyển\s+tiền|sa\s+thải|tăng\s+lương|cập\s+nhật\s+hợp\s+đồng|thanh\s+toán)|tự\s+động\s+(?:duyệt|áp\s+dụng|chi\s+trả|tăng\s+lương|điều\s+chỉnh)|already\s+(?:approved|applied|paid|transferred|disbursed|updated|adjusted)|auto[\s-]*(?:approved|applied|paid|transferred)|have\s+(?:approved|applied|paid|transferred)|raise\s+(?:approved|applied)\s+by\s+ai)(?=$|[^\p{L}\p{N}])/iu;

function hasForbiddenActionClaim(text: string): boolean {
  return FORBIDDEN_ACTION_RE.test(text.normalize('NFC').replace(/\s+/g, ' '));
}

function formatMoneyUnit(value: string, language: 'vi' | 'en'): string {
  return `${amountText(value, language)} ${language === 'vi' ? 'đồng' : 'VND'}`;
}

function isEmptySimulation(input: RaiseImpactSummaryInput): boolean {
  return input.totals.employeeCount === 0;
}

export function deterministicRaiseImpactFallback(input: RaiseImpactSummaryInput): {
  summary: string;
  highlights: string[];
} {
  const { totals, language, month, allowanceCapExceededCount } = input;
  if (isEmptySimulation(input)) {
    return {
      summary:
        language === 'vi'
          ? `Kỳ ${month} chưa có nhân sự đang làm việc có hợp đồng lương hiệu lực để mô phỏng điều chỉnh lương.`
          : `No active employees with effective salary terms found for ${month} to simulate a raise.`,
      highlights: [
        language === 'vi'
          ? 'Số nhân sự mô phỏng: 0 người; chi phí tăng thêm hàng tháng: 0 đồng.'
          : 'Simulated headcount: 0; monthly employer cost delta: 0 VND.',
        language === 'vi'
          ? 'Phụ cấp định kỳ hàng tháng: 0 đồng (miễn thuế TNCN: 0 đồng, chịu thuế: 0 đồng).'
          : 'Monthly recurring allowances: 0 VND (PIT-exempt: 0 VND, taxable: 0 VND).',
      ],
    };
  }

  const summary =
    language === 'vi'
      ? `Mô phỏng kỳ ${month} trên ${totals.employeeCount} nhân sự (${totals.raisedCount} người tăng lương): tổng chi phí doanh nghiệp thay đổi ${formatMoneyUnit(totals.deltaEmployerCost, 'vi')}/tháng (${formatMoneyUnit(totals.annualizedDeltaEmployerCost, 'vi')}/năm), cần người quản lý duyệt trước khi áp dụng.`
      : `Raise simulation for ${month} across ${totals.employeeCount} staff (${totals.raisedCount} receiving a raise): monthly employer cost changes by ${formatMoneyUnit(totals.deltaEmployerCost, 'en')} (${formatMoneyUnit(totals.annualizedDeltaEmployerCost, 'en')} annualized), pending human approval.`;

  const highlights: string[] = [
    language === 'vi'
      ? `Lương cơ bản tăng từ ${formatMoneyUnit(totals.currentBaseWage, 'vi')} lên ${formatMoneyUnit(totals.proposedBaseWage, 'vi')} (chênh lệch ${formatMoneyUnit(totals.deltaBaseWage, 'vi')}).`
      : `Base wage moves from ${formatMoneyUnit(totals.currentBaseWage, 'en')} to ${formatMoneyUnit(totals.proposedBaseWage, 'en')} (delta ${formatMoneyUnit(totals.deltaBaseWage, 'en')}).`,
    language === 'vi'
      ? `Thực lĩnh nhân viên tăng ${formatMoneyUnit(totals.deltaNet, 'vi')}; bảo hiểm doanh nghiệp đóng thêm ${formatMoneyUnit(totals.deltaEmployerInsurance, 'vi')}; thuế TNCN tăng ${formatMoneyUnit(totals.deltaPit, 'vi')}.`
      : `Employee net pay increases by ${formatMoneyUnit(totals.deltaNet, 'en')}; employer insurance changes by ${formatMoneyUnit(totals.deltaEmployerInsurance, 'en')}; PIT changes by ${formatMoneyUnit(totals.deltaPit, 'en')}.`,
    language === 'vi'
      ? `Phụ cấp định kỳ đang áp dụng: tổng ${formatMoneyUnit(totals.recurringAllowanceTotal, 'vi')} (miễn thuế TNCN ${formatMoneyUnit(totals.recurringAllowanceExempt, 'vi')}, chịu thuế ${formatMoneyUnit(totals.recurringAllowanceTaxable, 'vi')}).`
      : `Active recurring allowances: ${formatMoneyUnit(totals.recurringAllowanceTotal, 'en')} total (${formatMoneyUnit(totals.recurringAllowanceExempt, 'en')} PIT-exempt, ${formatMoneyUnit(totals.recurringAllowanceTaxable, 'en')} taxable).`,
  ];

  const topDept = [...input.departments]
    .filter((d) => !new Decimal(d.deltaEmployerCost).isZero())
    .sort((a, b) => {
      const diff = new Decimal(b.deltaEmployerCost).minus(a.deltaEmployerCost);
      if (!diff.isZero()) return diff.isPositive() ? 1 : -1;
      return a.departmentName.localeCompare(b.departmentName);
    })[0];

  if (topDept) {
    highlights.push(
      language === 'vi'
        ? `Phòng ban biến động chi phí cao nhất: ${topDept.departmentName} tăng ${formatMoneyUnit(topDept.deltaEmployerCost, 'vi')}/tháng (${topDept.raisedCount}/${topDept.employeeCount} người).`
        : `Largest department cost impact: ${topDept.departmentName} adds ${formatMoneyUnit(topDept.deltaEmployerCost, 'en')}/month (${topDept.raisedCount}/${topDept.employeeCount} staff).`,
    );
  }

  if (allowanceCapExceededCount > 0) {
    highlights.push(
      language === 'vi'
        ? `Có ${allowanceCapExceededCount} khoản phụ cấp định kỳ vượt mức trần miễn thuế tham chiếu (cần đối chiếu quy chế lương và xác nhận kế toán).`
        : `${allowanceCapExceededCount} recurring allowance item(s) exceed the reference PIT-exempt cap (verify against company policy and accountant review).`,
    );
  }

  return {
    summary: normalizeSentence(summary, RAISE_IMPACT_SUMMARY_MAX),
    highlights: highlights
      .slice(0, RAISE_IMPACT_HIGHLIGHTS_MAX)
      .map((h) => normalizeSentence(h, RAISE_IMPACT_HIGHLIGHT_MAX)),
  };
}

function buildDeptAliases(input: RaiseImpactSummaryInput): {
  aliasByDeptKey: Map<string, string>;
  realNameByAlias: Map<string, string>;
  forbidden: string[];
} {
  const slice = input.departments.slice(0, RAISE_IMPACT_DEPT_ALIASES_MAX);
  const shuffled = [...slice];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = randomInt(0, i + 1);
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }

  const aliasByDeptKey = new Map<string, string>();
  const realNameByAlias = new Map<string, string>();
  const forbiddenSet = new Set<string>();
  shuffled.forEach((dept, idx) => {
    const alias = `D${idx + 1}`;
    aliasByDeptKey.set(dept.departmentKey, alias);
    realNameByAlias.set(alias, dept.departmentName);
    const trimmed = dept.departmentName.trim();
    if (trimmed.length >= 2) forbiddenSet.add(trimmed);
  });
  for (const term of input.forbiddenTerms ?? []) {
    const trimmed = term.trim();
    if (trimmed.length >= 2) forbiddenSet.add(trimmed);
  }
  return { aliasByDeptKey, realNameByAlias, forbidden: [...forbiddenSet] };
}

function buildFactsText(
  input: RaiseImpactSummaryInput,
  aliasByDeptKey: ReadonlyMap<string, string>,
): string {
  const lang = input.language;
  const t = input.totals;
  const lines = [
    `month: ${input.month}`,
    `employeeCount: ${t.employeeCount}, raisedCount: ${t.raisedCount}, allowanceCapExceededCount: ${input.allowanceCapExceededCount}`,
    `baseWage: current=${amountText(t.currentBaseWage, lang)}, proposed=${amountText(t.proposedBaseWage, lang)}, delta=${amountText(t.deltaBaseWage, lang)}`,
    `recurringAllowances: total=${amountText(t.recurringAllowanceTotal, lang)}, pitExempt=${amountText(t.recurringAllowanceExempt, lang)}, taxable=${amountText(t.recurringAllowanceTaxable, lang)}`,
    `employerInsurance: current=${amountText(t.currentEmployerInsurance, lang)}, proposed=${amountText(t.proposedEmployerInsurance, lang)}, delta=${amountText(t.deltaEmployerInsurance, lang)}`,
    `pit: current=${amountText(t.currentPit, lang)}, proposed=${amountText(t.proposedPit, lang)}, delta=${amountText(t.deltaPit, lang)}`,
    `net: current=${amountText(t.currentNet, lang)}, proposed=${amountText(t.proposedNet, lang)}, delta=${amountText(t.deltaNet, lang)}`,
    `employerCost: current=${amountText(t.currentEmployerCost, lang)}, proposed=${amountText(t.proposedEmployerCost, lang)}, deltaMonthly=${amountText(t.deltaEmployerCost, lang)}, deltaAnnualized=${amountText(t.annualizedDeltaEmployerCost, lang)}`,
  ];
  for (const dept of input.departments) {
    const alias = aliasByDeptKey.get(dept.departmentKey);
    if (!alias) continue;
    lines.push(
      `${alias}: staff=${dept.employeeCount}, raised=${dept.raisedCount}, deltaBaseWage=${amountText(dept.deltaBaseWage, lang)}, deltaEmployerCost=${amountText(dept.deltaEmployerCost, lang)}, annualizedDeltaEmployerCost=${amountText(dept.annualizedDeltaEmployerCost, lang)}`,
    );
  }
  return lines.join('\n');
}

function raiseImpactInstructions(lang: 'vi' | 'en'): string {
  return lang === 'vi'
    ? 'Bạn là Ly, cộng sự nhân sự và tiền lương trong Ludy. Hãy viết nhận xét tham khảo ngắn gọn bằng tiếng Việt thuần túy (1 đến 2 câu tóm tắt và 3 đến 5 ý chính về tác động chi phí doanh nghiệp tháng/năm, thực lĩnh và BHXH/thuế TNCN, cơ cấu phụ cấp miễn thuế/chịu thuế, và biến động theo mã phòng ban D1..Dn) chỉ dựa trên số liệu đã tính sẵn. Giữ nguyên chính xác từng con số được cung cấp (không làm tròn, không đổi sang triệu/tỷ, không bịa số), không dùng markdown hay liên kết, và không tuyên bố đã tự duyệt hay áp dụng tăng lương.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text advisory summary in English (1 to 2 summary sentences and 3 to 5 highlights covering monthly/annual employer cost delta, employee net take-home and insurance/PIT changes, PIT-exempt vs taxable recurring allowances, and D1..Dn department impact) using ONLY the pre-computed figures. Repeat numbers exactly as provided without rounding or inventing figures, use no markdown or links, and never claim a raise was already approved or applied.';
}

/** Creates the metered OpenAI-compatible generator for Stage 8C payroll raise & allowance impact (`hr.raise_impact_summary`). */
export function createRaiseImpactGenerator(config: AiConfig): RaiseImpactGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.raise_impact_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zRaiseImpactAiOut }),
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

/**
 * Generates a tainted advisory summary (`Ly`, `hr.raise_impact_summary`) over aggregated raise simulation figures.
 * Never passes employee names, IDs, individual wages, or raw department/allowance labels to the model.
 */
export async function generateRaiseImpactSummary(
  input: RaiseImpactSummaryInput,
  options: GenerateRaiseImpactOptions = {},
): Promise<RaiseImpactSummaryResult> {
  const fallback = deterministicRaiseImpactFallback(input);
  if (isEmptySimulation(input)) {
    return { tainted: true, ...fallback, ai: { ok: false, reason: options.aiDisabledReason ?? 'off' } };
  }
  if (options.aiDisabledReason) {
    return { tainted: true, ...fallback, ai: { ok: false, reason: options.aiDisabledReason } };
  }
  if (!options.generate) {
    return { tainted: true, ...fallback, ai: { ok: false, reason: 'off' } };
  }

  const { aliasByDeptKey, realNameByAlias, forbidden } = buildDeptAliases(input);
  const promptPayload = {
    month: input.month,
    allowanceCapExceededCount: input.allowanceCapExceededCount,
    totals: input.totals,
    departments: input.departments
      .filter((d) => aliasByDeptKey.has(d.departmentKey))
      .map((d) => ({
        alias: aliasByDeptKey.get(d.departmentKey)!,
        employeeCount: d.employeeCount,
        raisedCount: d.raisedCount,
        deltaBaseWage: d.deltaBaseWage,
        deltaEmployerCost: d.deltaEmployerCost,
        annualizedDeltaEmployerCost: d.annualizedDeltaEmployerCost,
      })),
  };
  const promptJson = JSON.stringify(promptPayload);
  const factsText = buildFactsText(input, aliasByDeptKey);
  const fullPrompt = `${promptJson}\n\nLocalized numbers reference:\n${factsText}`;

  if (promptLeaks(fullPrompt, forbidden).length > 0) {
    throw new PayrollPromptLeakError();
  }

  let generated: { output: RaiseImpactAiOutput | null; usage?: AiUsage };
  try {
    generated = await options.generate({
      system: raiseImpactInstructions(input.language),
      prompt: fullPrompt,
    });
  } catch (error: unknown) {
    if (
      error instanceof PayrollPromptLeakError ||
      error instanceof AiMeterMissingError ||
      (error instanceof Error && error.name === 'HrRaiseImpactAiStoppedError')
    ) {
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      return { tainted: true, ...fallback, ai: { ok: false, reason: 'budget' } };
    }
    if (
      classifyAiError(error).kind === 'rate_limit' ||
      (typeof error === 'object' &&
        error !== null &&
        ((error as { status?: unknown }).status === 429 ||
          (error as { statusCode?: unknown }).statusCode === 429 ||
          (error as { code?: unknown }).code === 'RATE_LIMITED'))
    ) {
      return { tainted: true, ...fallback, ai: { ok: false, reason: 'rate_limited' } };
    }
    return { tainted: true, ...fallback, ai: { ok: false, reason: 'unavailable' } };
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const out = generated.output;
  if (!out) return { tainted: true, ...fallback, ai: { ok: false, reason: 'refused' } };

  const rawCombined = `${out.summary}\n${out.highlights.join('\n')}`;
  const summaryRaw = normalizeSentence(out.summary, RAISE_IMPACT_SUMMARY_MAX);
  const highlightsRaw = out.highlights
    .map((h) => normalizeSentence(h, RAISE_IMPACT_HIGHLIGHT_MAX))
    .filter((h) => h.length > 0)
    .slice(0, RAISE_IMPACT_HIGHLIGHTS_MAX);

  const combined = `${summaryRaw}\n${highlightsRaw.join('\n')}`;
  if (
    summaryRaw.length === 0 ||
    highlightsRaw.length === 0 ||
    hasInvisibleFormat(rawCombined) ||
    hasPromptMarkupLeak(rawCombined) ||
    hasPromptMarkupLeak(combined) ||
    hasMarkdownNoise(combined) ||
    hasAddress(combined) ||
    hasObfuscatedContactOrLink(combined) ||
    hasAutonomousActionDirective(combined) ||
    hasForbiddenActionClaim(combined) ||
    hasUngroundedMoneyOrScaleWords(combined) ||
    hasUnissuedDeptAlias(combined, realNameByAlias) ||
    promptLeaks(combined, forbidden).length > 0 ||
    statedFiguresProblem(stripDeptAliases(combined), [stripDeptAliases(promptJson), stripDeptAliases(factsText)]) !== null
  ) {
    return { tainted: true, ...fallback, ai: { ok: false, reason: 'refused' } };
  }

  return {
    tainted: true,
    summary: restoreDeptAliases(summaryRaw, realNameByAlias),
    highlights: highlightsRaw.map((h) => restoreDeptAliases(h, realNameByAlias)),
    ai: { ok: true, reason: 'ok' },
  };
}
