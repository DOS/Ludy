// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 10A (#2539 S10-1) AI coworker ("Ly"):
// `hr.payslip_delivery_summary`: pseudonymized (P1..Pn) delivery-readiness & exception summary for link-only payslip emails.
// Zero salary, PIT, BHXH, bank account, or raw employee PII ever enters the prompt; 100% deterministic fallback when AI is off/busy/budget/locked/no_data.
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
import { statedFiguresProblem } from './overview.ts';
import { PayrollPromptLeakError } from './payroll-coworker.ts';
import { hasMarkdownNoise } from './project-weekly-status.ts';
import { findForbiddenLeaks, hasRecruitingAddress } from './recruiting-coworker.ts';

export const PAYSLIP_DELIVERY_SUMMARY_MAX_CHARS = 600;
const P_ALIAS_RE = /^P\d+$/;
const ANY_OTHER_ALIAS_RE = /(?<![\p{L}\p{N}])(?:C\d{1,6}|E\d{1,6})(?![\p{L}\p{N}])/iu;
const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;

export type HrPayslipDeliverySummaryAiState =
  | 'used'
  | 'off'
  | 'busy'
  | 'budget'
  | 'failed'
  | 'locked'
  | 'no_data';

export interface HrPayslipDeliveryRowFact {
  alias: string;
  status: 'ready' | 'queued' | 'sent' | 'failed' | 'skipped_no_email';
  errorCode?: string | null;
}

export interface HrPayslipDeliverySummaryInput {
  language: 'vi' | 'en';
  month: string;
  runStatus: string;
  totalEligible: number;
  readyToSend: number;
  queued: number;
  sent: number;
  failed: number;
  skippedNoEmail: number;
  rows: readonly HrPayslipDeliveryRowFact[];
}

export interface HrPayslipDeliverySummaryOutcome {
  aiState: HrPayslipDeliverySummaryAiState;
  summary: string;
  deterministicSummary: string;
  usage: AiUsage | null;
}

export const zHrPayslipDeliveryAiOut = z.object({
  summary: z
    .string()
    .describe(
      `1 to 3 concise plain factual sentences in the requested language summarizing payslip notification readiness and issues (at most ${PAYSLIP_DELIVERY_SUMMARY_MAX_CHARS} chars). Mention only counts and P1..Pn aliases if relevant. Never invent numbers, names, emails, or salary amounts.`,
    ),
});
export type HrPayslipDeliveryAiOut = z.infer<typeof zHrPayslipDeliveryAiOut>;

export type HrPayslipDeliveryGenerator = (args: {
  system: string;
  prompt: string;
}) => Promise<{ output: HrPayslipDeliveryAiOut | null; usage?: AiUsage }>;

export interface SummarizePayslipDeliveryOptions {
  generate?: HrPayslipDeliveryGenerator | null;
  aiDisabledReason?: 'off' | 'busy' | 'budget' | 'failed';
  forbidden?: readonly string[];
  onUsage?: (usage: AiUsage) => void;
}

export function buildDeterministicPayslipDeliverySummary(
  input: HrPayslipDeliverySummaryInput,
): string {
  const month = plainLine(input.month, 16);
  if (input.totalEligible <= 0) {
    return input.language === 'en'
      ? `No calculated employee payslips are available yet for period ${month}.`
      : `Kỳ ${month} chưa có dòng lương nào được tính để gửi thông báo.`;
  }
  if (input.runStatus === 'draft') {
    return input.language === 'en'
      ? `Payroll run ${month} is still a draft (${input.totalEligible} employees). Approve the pay run before sending link-only payslip notifications.`
      : `Bảng lương kỳ ${month} đang ở trạng thái nháp (${input.totalEligible} nhân sự). Cần duyệt bảng lương trước khi gửi thông báo liên kết phiếu lương.`;
  }
  if (input.language === 'en') {
    const parts = [
      `Period ${month} (${input.totalEligible} employees): ${input.sent} sent, ${input.queued} queued, ${input.readyToSend} ready to send.`,
    ];
    if (input.failed > 0 || input.skippedNoEmail > 0) {
      parts.push(
        `Attention needed: ${input.failed} failed/suppressed and ${input.skippedNoEmail} missing linked member email.`,
      );
    } else {
      parts.push('All eligible employees have a valid linked email and no delivery errors.');
    }
    return parts.join(' ');
  }
  const parts = [
    `Kỳ ${month} (${input.totalEligible} nhân sự): ${input.sent} đã gửi, ${input.queued} đang chờ gửi, ${input.readyToSend} sẵn sàng gửi.`,
  ];
  if (input.failed > 0 || input.skippedNoEmail > 0) {
    parts.push(
      `Cần kiểm tra: ${input.failed} gửi lỗi/bị chặn và ${input.skippedNoEmail} nhân sự chưa có email tài khoản liên kết.`,
    );
  } else {
    parts.push('Tất cả nhân sự đủ điều kiện đều có email hợp lệ và chưa ghi nhận lỗi gửi.');
  }
  return parts.join(' ');
}

function payslipDeliveryInstructions(language: 'vi' | 'en'): string {
  return [
    `You are Ly, the HR coworker writing a brief delivery-readiness note in ${LANGUAGE[language]} for link-only PDPL-safe payslip email notifications.`,
    'You receive only aggregate delivery counts and pseudonymized employee aliases (P1, P2, ...).',
    'Never mention salary amounts, tax, insurance, bank accounts, employee names, or email addresses.',
    'Do not state any number that is not present in the facts given to you.',
    'Write plain sentences only (no markdown, no bullets, no links, no em dashes).',
    'State clearly that a human HR admin decides when to trigger or resend notifications.',
  ].join(' ');
}

function buildDeliveryPrompt(input: HrPayslipDeliverySummaryInput): {
  prompt: string;
  allowedFacts: string[];
} {
  for (const row of input.rows) {
    if (!P_ALIAS_RE.test(row.alias)) {
      throw new PayrollPromptLeakError();
    }
  }
  const sampleRows = input.rows
    .slice(0, 30)
    .map((r) => `${r.alias}: status=${r.status}${r.errorCode ? ` (${plainLine(r.errorCode, 40)})` : ''}`)
    .join('; ');
  const prompt = [
    `Language: ${LANGUAGE[input.language]}`,
    `Period: ${plainLine(input.month, 16)}`,
    `RunStatus: ${plainLine(input.runStatus, 20)}`,
    `TotalEligible: ${input.totalEligible}`,
    `ReadyToSend: ${input.readyToSend}`,
    `Queued: ${input.queued}`,
    `Sent: ${input.sent}`,
    `Failed: ${input.failed}`,
    `MissingEmail: ${input.skippedNoEmail}`,
    `PseudonymizedRows: ${sampleRows || 'none'}`,
  ].join('\n');

  const allowedFacts = [
    plainLine(input.month, 16),
    String(input.totalEligible),
    String(input.readyToSend),
    String(input.queued),
    String(input.sent),
    String(input.failed),
    String(input.skippedNoEmail),
    ...input.rows.slice(0, 30).map((r) => r.alias),
  ];

  return { prompt, allowedFacts };
}

function staticPromptSkeleton(language: 'vi' | 'en'): string {
  return buildDeliveryPrompt({
    language,
    month: '',
    runStatus: '',
    totalEligible: 0,
    readyToSend: 0,
    queued: 0,
    sent: 0,
    failed: 0,
    skippedNoEmail: 0,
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

export function createHrPayslipDeliveryGenerator(config: AiConfig): HrPayslipDeliveryGenerator {
  const timeoutMs = config.timeoutMs ?? 60_000;
  const retries = config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries };
  return async ({ system, prompt }) => {
    const { output, usage } = await metered('hr.payslip_delivery_summary', () =>
      generateText({
        model: chatModel(config),
        output: Output.object({ schema: zHrPayslipDeliveryAiOut }),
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

export async function summarizePayslipDeliveryReadiness(
  input: HrPayslipDeliverySummaryInput,
  options: SummarizePayslipDeliveryOptions = {},
): Promise<HrPayslipDeliverySummaryOutcome> {
  const deterministicSummary = buildDeterministicPayslipDeliverySummary(input);
  const forbidden = (options.forbidden ?? []).filter((t) => t.trim().length > 1);
  const { prompt, allowedFacts } = buildDeliveryPrompt(input);

  if (forbidden.length > 0) {
    const staticHits = new Set(findForbiddenLeaks(staticPromptSkeleton(input.language), forbidden));
    if (findForbiddenLeaks(prompt, forbidden).some((hit) => !staticHits.has(hit))) {
      throw new PayrollPromptLeakError();
    }
  }

  if (input.totalEligible <= 0) {
    return { aiState: 'no_data', summary: deterministicSummary, deterministicSummary, usage: null };
  }
  if (input.runStatus === 'draft') {
    return { aiState: 'locked', summary: deterministicSummary, deterministicSummary, usage: null };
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
      system: payslipDeliveryInstructions(input.language),
      prompt,
    });
    if (usage) options.onUsage?.(usage);

    const rawText = output?.summary ?? '';
    if (hasInvisibleFormat(rawText)) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const raw = sanitizeNoEmDash(plainLine(rawText, PAYSLIP_DELIVERY_SUMMARY_MAX_CHARS + 10));
    if (!raw || raw.length > PAYSLIP_DELIVERY_SUMMARY_MAX_CHARS) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const allowedAliases = new Set(input.rows.map((r) => r.alias.toUpperCase()));
    const statedAliases = raw.match(/(?<![\p{L}\p{N}])P\d+(?![\p{L}\p{N}])/giu) ?? [];
    if (statedAliases.some((a) => !allowedAliases.has(a.toUpperCase()))) {
      return { aiState: 'failed', summary: deterministicSummary, deterministicSummary, usage: usage ?? null };
    }
    const withoutAliases = raw.replace(/(?<![\p{L}\p{N}])P\d+(?![\p{L}\p{N}])/giu, ' ');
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
