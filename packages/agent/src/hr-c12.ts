// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 13B (#6741, S13-2) AI coworker ("Ly"):
// `hr.c12_reconcile_summary`: pseudonymized (E1..En) monthly BHXH C12 discrepancy summary.
// Receives only E1..En aliases, statuses, and deterministic decimal.js counts/totals (0 PII, 0 raw BHXH numbers).
// Enforces PayrollPromptLeakError + injection guards + grounded numeric checks + 100% deterministic fallback.
import { generateText, NoObjectGeneratedError, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError } from './errors.ts';
import { chatModel, type AiConfig, type AiUsage } from './index.ts';
import {
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  plainLine,
} from './injection-guards.ts';
import { AiBudgetExhaustedError, metered } from './meter.ts';
import { amountText, statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks, hasRecruitingAddress } from './recruiting-coworker.ts';

export const C12_RECONCILE_SUMMARY_MAX_CHARS = 700;
const E_ALIAS_RE = /^E\d+$/;
// Exclude C12 (the BHXH C12 form code itself) while blocking unintended C<n>/P<n> aliases.
const ANY_OTHER_ALIAS_RE = /(?<![\p{L}\p{N}])(?:(?!C12(?![\p{L}\p{N}]))C\d{1,6}|P\d{1,6})(?![\p{L}\p{N}])/iu;
const TEN_DIGIT_BHXH_RE = /(?<!\d)\d{10}(?!\d)/g;
const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;

export type HrC12SummaryAiState = 'used' | 'off' | 'busy' | 'budget' | 'failed' | 'no_data';

export interface HrC12SummaryRowFact {
  alias: string;
  status: 'matched' | 'base_mismatch' | 'missing_on_ludy' | 'missing_on_c12';
  wageDiff: string;
  employeeContribDiff: string;
  employerContribDiff: string;
}

export interface HrC12SummaryInput {
  language: 'vi' | 'en';
  periodMonth: string;
  payrollRunStatus: string | null;
  counts: {
    totalC12Rows: number;
    matchedCount: number;
    baseMismatchCount: number;
    missingOnLudyCount: number;
    missingOnC12Count: number;
  };
  totals: {
    c12TotalWage: string;
    c12TotalEmployeeContrib: string;
    c12TotalEmployerContrib: string;
    ludyTotalWage: string;
    ludyTotalEmployeeContrib: string;
    ludyTotalEmployerContrib: string;
    wageDiff: string;
    employeeContribDiff: string;
    employerContribDiff: string;
  };
  rows: readonly HrC12SummaryRowFact[];
}

export interface HrC12SummaryOutcome {
  aiState: HrC12SummaryAiState;
  summary: string;
  deterministicSummary: string;
  usage: AiUsage | null;
}

export const zHrC12AiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 concise factual sentences in the requested language summarizing the BHXH C12 reconciliation counts, discrepancy patterns, and totals (at most ${C12_RECONCILE_SUMMARY_MAX_CHARS} chars). Use only E1..En aliases and figures given in the prompt. Never invent numbers, names, or BHXH numbers, and note that a human HR/accountant confirms before any action.`,
    ),
});
export type HrC12AiOut = z.infer<typeof zHrC12AiOut>;

export type HrC12SummaryGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrC12AiOut | null; usage?: AiUsage }>;

export interface SummarizeC12Options {
  generate?: HrC12SummaryGenerator | null;
  aiDisabledReason?: 'off' | 'busy' | 'budget' | 'failed';
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

export function buildDeterministicC12Summary(input: HrC12SummaryInput): string {
  const month = plainLine(input.periodMonth, 16);
  const { counts, totals } = input;
  const totalIssues = counts.baseMismatchCount + counts.missingOnLudyCount + counts.missingOnC12Count;

  if (counts.totalC12Rows === 0 && counts.missingOnC12Count === 0) {
    return input.language === 'en'
      ? `No BHXH C12 rows are loaded for period ${month}.`
      : `Kỳ ${month} chưa có dòng dữ liệu BHXH C12 để đối chiếu.`;
  }

  if (input.language === 'en') {
    const parts = [
      `Period ${month}: ${counts.totalC12Rows} C12 rows (${counts.matchedCount} matched, ${counts.baseMismatchCount} base/contribution mismatch, ${counts.missingOnLudyCount} missing on Ludy, ${counts.missingOnC12Count} missing on C12).`,
      `Total insured wage C12 ${amountText(totals.c12TotalWage, 'en')} VND vs Ludy ${amountText(totals.ludyTotalWage, 'en')} VND (diff ${amountText(totals.wageDiff, 'en')} VND).`,
    ];
    if (totalIssues > 0) {
      parts.push('HR/accountant review is required before confirming.');
    } else {
      parts.push('All rows match Ludy payroll; HR/accountant may confirm this reconciliation.');
    }
    return parts.join(' ');
  }

  const parts = [
    `Kỳ ${month}: ${counts.totalC12Rows} dòng C12 (${counts.matchedCount} khớp, ${counts.baseMismatchCount} lệch mức/số đóng, ${counts.missingOnLudyCount} thiếu trên Ludy, ${counts.missingOnC12Count} thiếu trên C12).`,
    `Tổng lương đóng C12 ${amountText(totals.c12TotalWage, 'vi')} đ so với Ludy ${amountText(totals.ludyTotalWage, 'vi')} đ (chênh lệch ${amountText(totals.wageDiff, 'vi')} đ).`,
  ];
  if (totalIssues > 0) {
    parts.push('Cần nhân sự/kế toán kiểm tra các dòng lệch trước khi xác nhận.');
  } else {
    parts.push('Số liệu khớp hoàn toàn với bảng lương Ludy; nhân sự/kế toán có thể xác nhận đối chiếu.');
  }
  return parts.join(' ');
}

function c12Instructions(language: 'vi' | 'en'): string {
  return [
    `You are Ly, the HR coworker writing a brief monthly BHXH C12 reconciliation summary in ${LANGUAGE[language]}.`,
    'You receive only aggregate counts, decimal totals, and pseudonymized employee aliases (E1, E2, ...).',
    'Never mention real employee names, emails, BHXH numbers, or bank accounts.',
    'Do not state any number that is not present in the facts given to you.',
    'Write plain sentences only (no markdown, no bullets, no links, no em dashes).',
    'State clearly that a human HR admin or accountant reviews and confirms the reconciliation, and Ludy does not modify payroll runs or post accounting vouchers.',
  ].join(' ');
}

function buildC12Prompt(input: HrC12SummaryInput): {
  prompt: string;
  allowedFacts: string[];
} {
  for (const row of input.rows) {
    if (!E_ALIAS_RE.test(row.alias)) {
      throw new PayrollPromptLeakError();
    }
  }

  const discrepancyRows = input.rows
    .filter((r) => r.status !== 'matched')
    .slice(0, 30)
    .map(
      (r) =>
        `${r.alias}: status=${r.status}, wageDiff=${amountText(r.wageDiff, input.language)}, empDiff=${amountText(r.employeeContribDiff, input.language)}, erDiff=${amountText(r.employerContribDiff, input.language)}`,
    )
    .join('; ');

  const { counts, totals } = input;
  const month = plainLine(input.periodMonth, 16);
  const runStatus = plainLine(input.payrollRunStatus ?? 'none', 24);

  const prompt = [
    `Language: ${LANGUAGE[input.language]}`,
    `Period: ${month}`,
    `PayrollRunStatus: ${runStatus}`,
    `TotalC12Rows: ${counts.totalC12Rows}`,
    `Matched: ${counts.matchedCount}`,
    `BaseMismatch: ${counts.baseMismatchCount}`,
    `MissingOnLudy: ${counts.missingOnLudyCount}`,
    `MissingOnC12: ${counts.missingOnC12Count}`,
    `C12TotalWage: ${amountText(totals.c12TotalWage, input.language)}`,
    `LudyTotalWage: ${amountText(totals.ludyTotalWage, input.language)}`,
    `WageDiff: ${amountText(totals.wageDiff, input.language)}`,
    `C12EmployeeContrib: ${amountText(totals.c12TotalEmployeeContrib, input.language)}`,
    `LudyEmployeeContrib: ${amountText(totals.ludyTotalEmployeeContrib, input.language)}`,
    `EmployeeContribDiff: ${amountText(totals.employeeContribDiff, input.language)}`,
    `C12EmployerContrib: ${amountText(totals.c12TotalEmployerContrib, input.language)}`,
    `LudyEmployerContrib: ${amountText(totals.ludyTotalEmployerContrib, input.language)}`,
    `EmployerContribDiff: ${amountText(totals.employerContribDiff, input.language)}`,
    `DiscrepancyAliases: ${discrepancyRows || 'none'}`,
  ].join('\n');

  const moneyValues = [
    totals.c12TotalWage,
    totals.ludyTotalWage,
    totals.wageDiff,
    totals.c12TotalEmployeeContrib,
    totals.ludyTotalEmployeeContrib,
    totals.employeeContribDiff,
    totals.c12TotalEmployerContrib,
    totals.ludyTotalEmployerContrib,
    totals.employerContribDiff,
    ...input.rows
      .filter((r) => r.status !== 'matched')
      .slice(0, 30)
      .flatMap((r) => [r.wageDiff, r.employeeContribDiff, r.employerContribDiff]),
  ];

  const allowedFacts = [
    month,
    String(counts.totalC12Rows),
    String(counts.matchedCount),
    String(counts.baseMismatchCount),
    String(counts.missingOnLudyCount),
    String(counts.missingOnC12Count),
    ...moneyValues.flatMap((v) => [v, amountText(v, 'vi'), amountText(v, 'en')]),
    ...input.rows.slice(0, 30).map((r) => r.alias),
  ];

  return { prompt, allowedFacts };
}

function staticPromptSkeleton(language: 'vi' | 'en'): string {
  return buildC12Prompt({
    language,
    periodMonth: '',
    payrollRunStatus: null,
    counts: {
      totalC12Rows: 0,
      matchedCount: 0,
      baseMismatchCount: 0,
      missingOnLudyCount: 0,
      missingOnC12Count: 0,
    },
    totals: {
      c12TotalWage: '0',
      c12TotalEmployeeContrib: '0',
      c12TotalEmployerContrib: '0',
      ludyTotalWage: '0',
      ludyTotalEmployeeContrib: '0',
      ludyTotalEmployerContrib: '0',
      wageDiff: '0',
      employeeContribDiff: '0',
      employerContribDiff: '0',
    },
    rows: [],
  }).prompt;
}

function sanitizeNoEmDash(text: string): string {
  return text.replace(/[\u2013\u2014]/gu, '-');
}

function classifyCatch(error: unknown): 'budget' | 'busy' | 'failed' | null {
  if (error instanceof AiBudgetExhaustedError) return 'budget';
  const info = classifyAiError(error);
  if (
    info.kind === 'rate_limit' ||
    (typeof error === 'object' &&
      error !== null &&
      ((error as { status?: unknown }).status === 429 ||
        (error as { statusCode?: unknown }).statusCode === 429 ||
        (error as { code?: unknown }).code === 'RATE_LIMITED'))
  ) {
    return 'busy';
  }
  if (info.kind !== 'unknown' || NoObjectGeneratedError.isInstance(error)) {
    return 'failed';
  }
  return null;
}

export function createHrC12SummaryGenerator(config: AiConfig): HrC12SummaryGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.c12_reconcile_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrC12AiOut }),
        system,
        prompt,
        abortSignal: AbortSignal.timeout(timeoutMs),
        ...retries,
      }),
    );
    return {
      output: output ?? null,
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
      },
    };
  };
}

export async function summarizeC12Reconciliation(
  input: HrC12SummaryInput,
  options: SummarizeC12Options = {},
): Promise<HrC12SummaryOutcome> {
  const deterministicSummary = buildDeterministicC12Summary(input);
  const forbidden = (options.forbidden ?? []).filter((t) => t.trim().length > 1);
  const { prompt, allowedFacts } = buildC12Prompt(input);

  if (forbidden.length > 0) {
    const staticHits = new Set(findForbiddenLeaks(staticPromptSkeleton(input.language), forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }
  // Guard against any accidental 10-digit BHXH number in prompt text.
  for (const match of prompt.matchAll(TEN_DIGIT_BHXH_RE)) {
    if (!allowedFacts.some((f) => f.includes(match[0]))) {
      throw new PayrollPromptLeakError();
    }
  }

  if (input.counts.totalC12Rows === 0 && input.counts.missingOnC12Count === 0) {
    return { aiState: 'no_data', summary: deterministicSummary, deterministicSummary, usage: null };
  }

  const generate = options.generate;
  if (!generate) {
    return {
      aiState: options.aiDisabledReason ?? 'off',
      summary: deterministicSummary,
      deterministicSummary,
      usage: null,
    };
  }

  try {
    const { output, usage } = await generate({
      system: c12Instructions(input.language),
      prompt,
    });
    if (usage) options.onUsage?.(usage);

    const rawText = output?.summary ?? '';
    if (hasInvisibleFormat(rawText)) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const raw = sanitizeNoEmDash(plainLine(rawText, C12_RECONCILE_SUMMARY_MAX_CHARS + 10));
    if (!raw || raw.length > C12_RECONCILE_SUMMARY_MAX_CHARS) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const allowedAliases = new Set(input.rows.map((r) => r.alias.toUpperCase()));
    const statedAliases = raw.match(/(?<![\p{L}\p{N}])E\d+(?![\p{L}\p{N}])/giu) ?? [];
    if (statedAliases.some((a) => !allowedAliases.has(a.toUpperCase()))) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const withoutAliases = raw.replace(/(?<![\p{L}\p{N}])(?:E\d+|C12)(?![\p{L}\p{N}])/giu, ' ');
    if (
      (forbidden.length > 0 && findForbiddenLeaks(raw, forbidden).length > 0) ||
      ANY_OTHER_ALIAS_RE.test(raw) ||
      hasRecruitingAddress(raw) ||
      hasMarkdownNoise(raw) ||
      hasAutonomousActionDirective(raw) ||
      hasObfuscatedContactOrLink(raw) ||
      hasPromptMarkupLeak(raw) ||
      statedFiguresProblem(withoutAliases, allowedFacts) !== null
    ) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    return { aiState: 'used', summary: raw, deterministicSummary, usage: usage ?? null };
  } catch (error: unknown) {
    if (error instanceof PayrollPromptLeakError) throw error;
    const classified = classifyCatch(error);
    if (classified) {
      return { aiState: classified, summary: deterministicSummary, deterministicSummary, usage: null };
    }
    return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: null };
  }
}
