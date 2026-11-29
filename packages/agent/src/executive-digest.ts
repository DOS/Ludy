// SPDX-License-Identifier: AGPL-3.0-only
// Executive HR & Payroll Digest coworker ("Ly", COWORKER_BY_MODULE['hr'] === 'finance') for Stage 7C (#5380).
//
// Reads ONLY aggregated department-level metrics and monthly totals. Department names are replaced with
// randomized D1..Dn aliases in the prompt so zero employee names, IDs, emails, CCCD, individual salaries,
// or raw org/department labels leave the server. Verified via `promptLeaks` -> `PayrollPromptLeakError`.
// Any model refusal, budget exhaustion, rate limit, or error falls back 100% deterministically.
import { randomInt } from 'node:crypto';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { amountText, statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError, promptLeaks } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { hasAddress } from './reminder.ts';

export const EXECUTIVE_DIGEST_SUMMARY_MAX = 360;
export const EXECUTIVE_DIGEST_HIGHLIGHT_MAX = 220;
export const EXECUTIVE_DIGEST_HIGHLIGHTS_MAX = 5;
export const EXECUTIVE_DIGEST_ALIASES_MAX = 40;

export type HrExecutiveDigestAiReason = 'ok' | 'off' | 'budget' | 'rate_limited' | 'refused' | 'unavailable';

export interface ExecutiveDigestKpis {
  activeHeadcount: number;
  startHeadcount: number;
  newHiresCount: number;
  leaversCount: number;
  turnoverRatePct: string;
  latestPayrollMonth: string | null;
  latestPayrollStatus: string | null;
  payrollGrossTotal: string;
  payrollNetTotal: string;
  payrollEmployerCostTotal: string;
  remainingLeaveDaysTotal: string;
  leaveLiabilityAmount: string;
}

export interface ExecutiveDigestDepartmentMetric {
  departmentKey: string;
  departmentName: string;
  activeHeadcount: number;
  latestGross: string;
  latestEmployerCost: string;
  windowGross: string;
  windowEmployerCost: string;
  windowOvertimeHours: string;
  windowLeavers: number;
  windowNewHires: number;
}

export interface ExecutiveDigestMonthlyMetric {
  month: string;
  activeHeadcount: number;
  newHires: number;
  leavers: number;
  turnoverRatePct: string;
  payrollGross: string;
  payrollEmployerCost: string;
  overtimeHours: string;
}

export interface ExecutiveDigestInput {
  asOfMonth: string;
  windowMonths: 6 | 12;
  language: 'vi' | 'en';
  kpis: ExecutiveDigestKpis;
  departments: readonly ExecutiveDigestDepartmentMetric[];
  monthlyTotals: readonly ExecutiveDigestMonthlyMetric[];
  /** Optional server-only leak-guard list (employee names/IDs/emails, legal entity name); never sent to the model. */
  forbiddenTerms?: readonly string[];
}

export interface ExecutiveDigestResult {
  summary: string;
  highlights: string[];
  ai: {
    ok: boolean;
    reason: HrExecutiveDigestAiReason;
  };
}

const zExecutiveDigestAiOut = z.object({
  summary: z
    .string()
    .describe(`1 to 2 plain-text sentences summarizing executive HR & payroll metrics (<= ${EXECUTIVE_DIGEST_SUMMARY_MAX} chars, no markdown, no invented numbers)`),
  highlights: z
    .array(z.string())
    .min(1)
    .max(EXECUTIVE_DIGEST_HIGHLIGHTS_MAX)
    .describe(`3 to ${EXECUTIVE_DIGEST_HIGHLIGHTS_MAX} concise bullet points on payroll fund, employer cost, overtime hours, headcount/turnover, and leave liability using D1..Dn labels only`),
});
export type ExecutiveDigestAiOutput = z.infer<typeof zExecutiveDigestAiOut>;

export type ExecutiveDigestGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: ExecutiveDigestAiOutput | null; usage?: AiUsage }>;

export interface GenerateExecutiveDigestOptions {
  generate?: ExecutiveDigestGenerator | null;
  aiDisabledReason?: Exclude<HrExecutiveDigestAiReason, 'ok' | 'refused'>;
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
  const cleaned = s.replace(/\u2014/g, '-').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

const FORBIDDEN_ACTION_RE =
  /(?:^|[^\p{L}\p{N}])(?:đã\s+(?:duyệt|chốt|chi\s+trả|chuyển\s+khoản|chuyển\s+tiền|sa\s+thải|tăng\s+lương|cập\s+nhật|thanh\s+toán)|tự\s+động\s+(?:duyệt|chi\s+trả|chuyển\s+tiền|điều\s+chỉnh)|already\s+(?:approved|paid|transferred|disbursed|updated|adjusted)|auto[\s-]*(?:approved|paid|transferred)|have\s+(?:approved|paid|transferred)|payroll\s+(?:approved|disbursed)\s+by\s+ai)(?=$|[^\p{L}\p{N}])/iu;

function hasForbiddenActionClaim(text: string): boolean {
  return FORBIDDEN_ACTION_RE.test(text.normalize('NFC').replace(/\s+/g, ' '));
}

function formatMoneyUnit(value: string, language: 'vi' | 'en'): string {
  return `${amountText(value, language)} ${language === 'vi' ? 'đồng' : 'VND'}`;
}

function formatPct(value: string, language: 'vi' | 'en'): string {
  return language === 'vi' ? `${value.replace('.', ',')}%` : `${value}%`;
}

function isEmptyDataset(input: ExecutiveDigestInput): boolean {
  const k = input.kpis;
  return (
    k.activeHeadcount === 0 &&
    k.leaversCount === 0 &&
    k.newHiresCount === 0 &&
    k.latestPayrollMonth === null &&
    new Decimal(k.leaveLiabilityAmount).isZero() &&
    input.monthlyTotals.every((m) => new Decimal(m.overtimeHours).isZero())
  );
}

function deterministicExecutiveDigestFallback(input: ExecutiveDigestInput): {
  summary: string;
  highlights: string[];
} {
  const { kpis, language, asOfMonth, windowMonths } = input;
  if (isEmptyDataset(input)) {
    return {
      summary:
        language === 'vi'
          ? `Kỳ ${asOfMonth} chưa ghi nhận dữ liệu nhân sự hoặc bảng lương trong phạm vi pháp nhân đã chọn.`
          : `No employee or payroll figures recorded for ${asOfMonth} in the selected legal entity.`,
      highlights: [
        language === 'vi'
          ? 'Nhân sự đang làm việc: 0 người; tỷ lệ nghỉ việc tháng: 0,0%.'
          : 'Active headcount: 0; monthly turnover rate: 0.0%.',
        language === 'vi'
          ? 'Quỹ lương và chi phí doanh nghiệp: 0 đồng.'
          : 'Payroll fund and employer cost: 0 VND.',
        language === 'vi'
          ? 'Nghĩa vụ phép năm còn lại: 0 ngày (0 đồng).'
          : 'Remaining annual leave liability: 0 days (0 VND).',
      ],
    };
  }

  const totalOtWindow = input.departments.reduce((acc, d) => acc.plus(d.windowOvertimeHours), new Decimal(0));
  const topCostDept = [...input.departments].sort((a, b) => {
    const diff = new Decimal(b.windowEmployerCost).minus(a.windowEmployerCost);
    if (!diff.isZero()) return diff.isPositive() ? 1 : -1;
    return a.departmentName.localeCompare(b.departmentName);
  })[0];
  const topOtDept = [...input.departments]
    .filter((d) => new Decimal(d.windowOvertimeHours).greaterThan(0))
    .sort((a, b) => {
      const diff = new Decimal(b.windowOvertimeHours).minus(a.windowOvertimeHours);
      if (!diff.isZero()) return diff.isPositive() ? 1 : -1;
      return a.departmentName.localeCompare(b.departmentName);
    })[0];

  const summary =
    language === 'vi'
      ? `Tháng ${asOfMonth} có ${kpis.activeHeadcount} nhân sự đang làm việc (tỷ lệ nghỉ việc ${formatPct(kpis.turnoverRatePct, 'vi')}), chi phí người sử dụng lao động kỳ lương ${kpis.latestPayrollMonth ?? asOfMonth} là ${formatMoneyUnit(kpis.payrollEmployerCostTotal, 'vi')}.`
      : `For ${asOfMonth}, active headcount is ${kpis.activeHeadcount} (${formatPct(kpis.turnoverRatePct, 'en')} monthly turnover) with employer payroll cost of ${formatMoneyUnit(kpis.payrollEmployerCostTotal, 'en')} in ${kpis.latestPayrollMonth ?? asOfMonth}.`;

  const highlights: string[] = [];

  if (kpis.latestPayrollMonth) {
    highlights.push(
      language === 'vi'
        ? `Quỹ lương kỳ ${kpis.latestPayrollMonth}: tổng thu nhập ${formatMoneyUnit(kpis.payrollGrossTotal, 'vi')}, thực lĩnh ${formatMoneyUnit(kpis.payrollNetTotal, 'vi')}, chi phí doanh nghiệp ${formatMoneyUnit(kpis.payrollEmployerCostTotal, 'vi')}.`
        : `Payroll for ${kpis.latestPayrollMonth}: gross ${formatMoneyUnit(kpis.payrollGrossTotal, 'en')}, net ${formatMoneyUnit(kpis.payrollNetTotal, 'en')}, employer cost ${formatMoneyUnit(kpis.payrollEmployerCostTotal, 'en')}.`,
    );
  } else {
    highlights.push(
      language === 'vi'
        ? `Chưa có bảng lương nào tính tới tháng ${asOfMonth}.`
        : `No payroll run recorded up to ${asOfMonth}.`,
    );
  }

  if (topCostDept && new Decimal(topCostDept.windowEmployerCost).greaterThan(0)) {
    highlights.push(
      language === 'vi'
        ? `Trong ${windowMonths} tháng gần nhất, ${topCostDept.departmentName} có chi phí doanh nghiệp cao nhất (${formatMoneyUnit(topCostDept.windowEmployerCost, 'vi')}, ${topCostDept.activeHeadcount} người).`
        : `Over the last ${windowMonths} months, ${topCostDept.departmentName} led employer cost at ${formatMoneyUnit(topCostDept.windowEmployerCost, 'en')} (${topCostDept.activeHeadcount} active staff).`,
    );
  }

  if (topOtDept) {
    highlights.push(
      language === 'vi'
        ? `Tổng giờ làm thêm đã duyệt ${windowMonths} tháng là ${amountText(totalOtWindow.toFixed(), 'vi')} giờ; nhiều nhất tại ${topOtDept.departmentName} (${amountText(topOtDept.windowOvertimeHours, 'vi')} giờ).`
        : `Approved overtime totaled ${amountText(totalOtWindow.toFixed(), 'en')} hours over ${windowMonths} months, highest in ${topOtDept.departmentName} (${amountText(topOtDept.windowOvertimeHours, 'en')} hours).`,
    );
  } else {
    highlights.push(
      language === 'vi'
        ? `Chưa phát sinh giờ làm thêm đã duyệt trong ${windowMonths} tháng gần nhất.`
        : `No approved overtime hours recorded in the last ${windowMonths} months.`,
    );
  }

  highlights.push(
    language === 'vi'
      ? `Biến động nhân sự tháng ${asOfMonth}: tuyển mới ${kpis.newHiresCount}, nghỉ việc ${kpis.leaversCount} (tỷ lệ nghỉ việc ${formatPct(kpis.turnoverRatePct, 'vi')}).`
      : `Headcount movement in ${asOfMonth}: ${kpis.newHiresCount} new hire(s), ${kpis.leaversCount} leaver(s) (${formatPct(kpis.turnoverRatePct, 'en')} turnover).`,
  );

  highlights.push(
    language === 'vi'
      ? `Quỹ phép năm còn lại: ${amountText(kpis.remainingLeaveDaysTotal, 'vi')} ngày, ước tính nghĩa vụ chi trả ${formatMoneyUnit(kpis.leaveLiabilityAmount, 'vi')}.`
      : `Remaining annual leave balance: ${amountText(kpis.remainingLeaveDaysTotal, 'en')} day(s), estimated liability ${formatMoneyUnit(kpis.leaveLiabilityAmount, 'en')}.`,
  );

  return {
    summary: normalizeSentence(summary, EXECUTIVE_DIGEST_SUMMARY_MAX),
    highlights: highlights.slice(0, EXECUTIVE_DIGEST_HIGHLIGHTS_MAX).map((h) => normalizeSentence(h, EXECUTIVE_DIGEST_HIGHLIGHT_MAX)),
  };
}

function buildDeptAliases(input: ExecutiveDigestInput): {
  aliasByDeptKey: Map<string, string>;
  realNameByAlias: Map<string, string>;
  forbidden: string[];
} {
  const slice = input.departments.slice(0, EXECUTIVE_DIGEST_ALIASES_MAX);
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
  input: ExecutiveDigestInput,
  aliasByDeptKey: ReadonlyMap<string, string>,
): string {
  const lang = input.language;
  const k = input.kpis;
  const lines = [
    `asOfMonth: ${input.asOfMonth}`,
    `windowMonths: ${input.windowMonths}`,
    `activeHeadcount: ${k.activeHeadcount}, startHeadcount: ${k.startHeadcount}, newHires: ${k.newHiresCount}, leavers: ${k.leaversCount}, turnoverRatePct: ${k.turnoverRatePct} (${formatPct(k.turnoverRatePct, lang)})`,
    `latestPayrollMonth: ${k.latestPayrollMonth ?? 'none'}, gross: ${amountText(k.payrollGrossTotal, lang)}, net: ${amountText(k.payrollNetTotal, lang)}, employerCost: ${amountText(k.payrollEmployerCostTotal, lang)}`,
    `remainingLeaveDays: ${amountText(k.remainingLeaveDaysTotal, lang)}, leaveLiability: ${amountText(k.leaveLiabilityAmount, lang)}`,
  ];
  for (const dept of input.departments) {
    const alias = aliasByDeptKey.get(dept.departmentKey);
    if (!alias) continue;
    lines.push(
      `${alias}: active=${dept.activeHeadcount}, latestGross=${amountText(dept.latestGross, lang)}, latestEmployerCost=${amountText(dept.latestEmployerCost, lang)}, windowGross=${amountText(dept.windowGross, lang)}, windowEmployerCost=${amountText(dept.windowEmployerCost, lang)}, windowOvertimeHours=${amountText(dept.windowOvertimeHours, lang)}, windowNewHires=${dept.windowNewHires}, windowLeavers=${dept.windowLeavers}`,
    );
  }
  for (const m of input.monthlyTotals) {
    lines.push(
      `${m.month}: active=${m.activeHeadcount}, newHires=${m.newHires}, leavers=${m.leavers}, turnover=${m.turnoverRatePct}%, gross=${amountText(m.payrollGross, lang)}, employerCost=${amountText(m.payrollEmployerCost, lang)}, overtimeHours=${amountText(m.overtimeHours, lang)}`,
    );
  }
  return lines.join('\n');
}

function executiveDigestInstructions(lang: 'vi' | 'en'): string {
  return lang === 'vi'
    ? 'Bạn là Ly, cộng sự nhân sự và tiền lương trong Ludy. Hãy viết bản tóm tắt điều hành ngắn gọn bằng tiếng Việt thuần túy (1 đến 2 câu tóm tắt và 3 đến 5 gạch đầu dòng về biến động quỹ lương, chi phí doanh nghiệp, giờ làm thêm, biến động nhân sự và nghĩa vụ phép năm) chỉ dựa trên số liệu tổng hợp và mã phòng ban D1..Dn được cung cấp. Dùng đúng nguyên các con số đã cho (không làm tròn, không viết triệu/tỷ, không bịa số), không viết liên kết hay markdown, và không tuyên bố đã tự duyệt hay chi trả lương.'
    : 'You are Ly, the HR and payroll coworker in Ludy. Write a concise plain-text executive digest in English (1 to 2 summary sentences and 3 to 5 bullet highlights on payroll fund, employer cost, overtime hours, headcount turnover, and annual leave liability) using ONLY the provided aggregate metrics and D1..Dn department aliases. Repeat numbers exactly as given without scaling or inventing figures, use no markdown or links, and never claim to approve or disburse payroll.';
}

/** Creates the metered OpenAI-compatible generator for executive HR & payroll digests (`hr.executive_digest`). */
export function createExecutiveDigestGenerator(config: AiConfig): ExecutiveDigestGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.executive_digest', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zExecutiveDigestAiOut }),
        system,
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...retries,
      }),
    );
    return { output: output ?? null, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 } };
  };
}

/**
 * Generates a read-only executive digest (`Ly`, `hr.executive_digest`) from aggregated department totals only.
 * Never passes employee names, IDs, emails, CCCD, individual salaries, or raw department names to the model.
 * Refuses with `PayrollPromptLeakError` if any forbidden value enters the prompt.
 */
export async function generateExecutiveDigest(
  input: ExecutiveDigestInput,
  options: GenerateExecutiveDigestOptions = {},
): Promise<ExecutiveDigestResult> {
  const fallback = deterministicExecutiveDigestFallback(input);
  if (isEmptyDataset(input)) {
    return { ...fallback, ai: { ok: false, reason: options.aiDisabledReason ?? 'off' } };
  }
  if (options.aiDisabledReason) {
    return { ...fallback, ai: { ok: false, reason: options.aiDisabledReason } };
  }
  if (!options.generate) {
    return { ...fallback, ai: { ok: false, reason: 'off' } };
  }

  const { aliasByDeptKey, realNameByAlias, forbidden } = buildDeptAliases(input);
  const promptPayload = {
    asOfMonth: input.asOfMonth,
    windowMonths: input.windowMonths,
    kpis: input.kpis,
    departments: input.departments
      .filter((d) => aliasByDeptKey.has(d.departmentKey))
      .map((d) => ({
        alias: aliasByDeptKey.get(d.departmentKey)!,
        activeHeadcount: d.activeHeadcount,
        latestGross: d.latestGross,
        latestEmployerCost: d.latestEmployerCost,
        windowGross: d.windowGross,
        windowEmployerCost: d.windowEmployerCost,
        windowOvertimeHours: d.windowOvertimeHours,
        windowNewHires: d.windowNewHires,
        windowLeavers: d.windowLeavers,
      })),
    monthlyTotals: input.monthlyTotals,
  };
  const prompt = JSON.stringify(promptPayload);
  const factsText = buildFactsText(input, aliasByDeptKey);

  if (promptLeaks(prompt, forbidden).length > 0) {
    throw new PayrollPromptLeakError();
  }

  let generated: { output: ExecutiveDigestAiOutput | null; usage?: AiUsage };
  try {
    generated = await options.generate({
      system: executiveDigestInstructions(input.language),
      prompt: `${prompt}\n\nLocalized numbers reference:\n${factsText}`,
    });
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    if (error instanceof AiBudgetExhaustedError) {
      return { ...fallback, ai: { ok: false, reason: 'budget' } };
    }
    if (
      classifyAiError(error).kind === 'rate_limit' ||
      (typeof error === 'object' &&
        error !== null &&
        ((error as { status?: unknown }).status === 429 ||
          (error as { statusCode?: unknown }).statusCode === 429 ||
          (error as { code?: unknown }).code === 'RATE_LIMITED'))
    ) {
      return { ...fallback, ai: { ok: false, reason: 'rate_limited' } };
    }
    return { ...fallback, ai: { ok: false, reason: 'unavailable' } };
  }
  if (generated.usage) options.onUsage?.(generated.usage);

  const out = generated.output;
  if (!out) return { ...fallback, ai: { ok: false, reason: 'refused' } };

  const summaryRaw = normalizeSentence(out.summary, EXECUTIVE_DIGEST_SUMMARY_MAX);
  const highlightsRaw = out.highlights
    .map((h) => normalizeSentence(h, EXECUTIVE_DIGEST_HIGHLIGHT_MAX))
    .filter((h) => h.length > 0)
    .slice(0, EXECUTIVE_DIGEST_HIGHLIGHTS_MAX);

  const combined = `${summaryRaw}\n${highlightsRaw.join('\n')}`;
  if (
    summaryRaw.length === 0 ||
    highlightsRaw.length === 0 ||
    hasMarkdownNoise(combined) ||
    hasAddress(combined) ||
    hasForbiddenActionClaim(combined) ||
    hasUnissuedDeptAlias(combined, realNameByAlias) ||
    promptLeaks(combined, forbidden).length > 0 ||
    statedFiguresProblem(stripDeptAliases(combined), [stripDeptAliases(prompt), stripDeptAliases(factsText)]) !== null
  ) {
    return { ...fallback, ai: { ok: false, reason: 'refused' } };
  }

  return {
    summary: restoreDeptAliases(summaryRaw, realNameByAlias),
    highlights: highlightsRaw.map((h) => restoreDeptAliases(h, realNameByAlias)),
    ai: { ok: true, reason: 'ok' },
  };
}
