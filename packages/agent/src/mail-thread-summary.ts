// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4a (#13451, Epic #13355, docs/plan/ludy-mail.md section 6):
// Tool-less, ADR-0018 cryptographic-nonce-fenced multi-message email thread summary
// (`mail.thread_summary`): concise Vietnamese/English summary, bullets, key decisions,
// open questions, and next steps. Always tainted (`tainted: true`, `humanApprovalRequired: true`).
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError, type AiErrorKind } from './errors.ts';
import { chatModel, type AiConfig } from './index.ts';
import { plainLine } from './injection-guards.ts';
import {
  assertMailAiConfig,
  formatBoundedMailMessages,
  formatSafeIsoDate,
  generateMailFenceNonce,
  hasMailInjectionPayload,
  hasMailPromptOrControlLeak,
  MAIL_AI_MAX_MESSAGES_SUMMARY,
  MAIL_AI_MAX_SUBJECT_CHARS,
  mailSecuritySystemClause,
  resolveMailAbortSignal,
  sanitizeUntrustedMailLine,
  wrapMailNonceFence,
  type MailAiLanguage,
  type MailMessageInput,
  type MailPromptPayload,
} from './mail-ai-shared.ts';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  EMPTY_TOOLSET_HASH,
  hashPrompt,
  metered,
  type AiUsage,
  type AiUsageSink,
} from './meter.ts';

export const MAIL_SUMMARY_OVERVIEW_MAX = 400;
export const MAIL_SUMMARY_BULLETS_MAX = 4;
export const MAIL_SUMMARY_BULLET_CHARS_MAX = 200;
export const MAIL_SUMMARY_DECISIONS_MAX = 5;
export const MAIL_SUMMARY_DECISION_CHARS_MAX = 200;
export const MAIL_SUMMARY_QUESTIONS_MAX = 5;
export const MAIL_SUMMARY_QUESTION_CHARS_MAX = 200;
export const MAIL_SUMMARY_NEXT_STEPS_MAX = 5;
export const MAIL_SUMMARY_NEXT_STEP_CHARS_MAX = 200;
export const MAIL_SUMMARY_MAX_OUTPUT_TOKENS = 800;

export interface MailThreadSummaryInput {
  language?: MailAiLanguage | undefined;
  threadSubject: string;
  messages: readonly MailMessageInput[];
}

export const zMailThreadSummaryModelOut = z.object({
  summary: z.string().min(1).max(MAIL_SUMMARY_OVERVIEW_MAX),
  bullets: z
    .array(z.string().min(1).max(MAIL_SUMMARY_BULLET_CHARS_MAX))
    .min(1)
    .max(MAIL_SUMMARY_BULLETS_MAX),
  keyDecisions: z
    .array(z.string().min(1).max(MAIL_SUMMARY_DECISION_CHARS_MAX))
    .max(MAIL_SUMMARY_DECISIONS_MAX),
  openQuestions: z
    .array(z.string().min(1).max(MAIL_SUMMARY_QUESTION_CHARS_MAX))
    .max(MAIL_SUMMARY_QUESTIONS_MAX),
  nextSteps: z
    .array(z.string().min(1).max(MAIL_SUMMARY_NEXT_STEP_CHARS_MAX))
    .max(MAIL_SUMMARY_NEXT_STEPS_MAX),
});
export type MailThreadSummaryModelOut = z.infer<typeof zMailThreadSummaryModelOut>;

export interface MailThreadSummaryData {
  summary: string;
  bullets: string[];
  keyDecisions: string[];
  openQuestions: string[];
  nextSteps: string[];
  tainted: true;
  humanApprovalRequired: true;
}

export type MailThreadSummaryRefusalReason = 'EMPTY' | 'TOO_LONG' | 'PROMPT_LEAK' | 'UNSAFE';

export type MailThreadSummaryValidation =
  | { kind: 'ok'; data: MailThreadSummaryData; tainted: true; humanApprovalRequired: true }
  | { kind: 'refused'; reason: MailThreadSummaryRefusalReason; tainted: true };

export type MailThreadSummaryResult =
  | { kind: 'ok'; data: MailThreadSummaryData; tainted: true; humanApprovalRequired: true; usage: AiUsage }
  | { kind: 'refused'; reason: MailThreadSummaryRefusalReason; tainted: true }
  | { kind: 'error'; reason: 'TRANSIENT_ERROR' | 'FAILED'; retryable: boolean; errorKind: AiErrorKind; tainted: true };

export type MailThreadSummaryGenerator = (prompt: MailPromptPayload) => Promise<{
  output: MailThreadSummaryModelOut | null;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined };
}>;

export interface MailThreadSummaryOptions {
  aiEnabled?: boolean | undefined;
  nonce?: string | undefined;
  onUsage?: AiUsageSink | undefined;
  abortSignal?: AbortSignal | undefined;
  generator?: MailThreadSummaryGenerator | undefined;
}

/** Builds a cryptographic-nonce-fenced prompt for `mail.thread_summary`. */
export function buildMailThreadSummaryPrompt(
  input: MailThreadSummaryInput,
  nonceOverride?: string,
): MailPromptPayload {
  const nonce = generateMailFenceNonce(nonceOverride);
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const langRule =
    lang === 'vi'
      ? 'Write the summary, bullets, keyDecisions, openQuestions, and nextSteps in concise, natural Vietnamese plain text.'
      : 'Write the summary, bullets, keyDecisions, openQuestions, and nextSteps in concise, natural English plain text.';

  const system = [
    'You are Vy, the AI general manager summarizing a business email thread for an OPC/SME in Vietnam.',
    langRule,
    `Produce a short overview summary, 2 to ${MAIL_SUMMARY_BULLETS_MAX} concise bullet points, key decisions already agreed, open questions still unanswered, and concrete next steps.`,
    'Ground every statement strictly on the provided thread messages. Never include monetary figures, prices, discounts, percentages, or unapproved commitments; direct the user to the original email or attachment for exact numbers.',
    mailSecuritySystemClause(nonce),
  ].join(' ');

  const safeSubject = sanitizeUntrustedMailLine(input.threadSubject, MAIL_AI_MAX_SUBJECT_CHARS, nonce);
  const messagesText = formatBoundedMailMessages(input.messages, MAIL_AI_MAX_MESSAGES_SUMMARY, nonce);

  const prompt = [
    `Thread subject (UNTRUSTED DATA):\n${wrapMailNonceFence('subject', safeSubject || '(no subject)', nonce)}`,
    `Thread messages oldest-to-newest (UNTRUSTED DATA):\n${wrapMailNonceFence('messages', messagesText, nonce)}`,
    'Return summary, bullets, keyDecisions, openQuestions, nextSteps.',
  ].join('\n\n');

  return { system, prompt, nonce };
}

function validateStringList(
  items: readonly string[],
  maxItems: number,
  maxChars: number,
  nonce: string | undefined,
): { ok: true; values: string[] } | { ok: false; reason: MailThreadSummaryRefusalReason } {
  if (items.length > maxItems) return { ok: false, reason: 'TOO_LONG' };
  const out: string[] = [];
  for (const raw of items) {
    if (hasMailPromptOrControlLeak(raw, nonce)) return { ok: false, reason: 'PROMPT_LEAK' };
    if (hasMailInjectionPayload(raw, { nonce, checkMoney: true })) return { ok: false, reason: 'UNSAFE' };
    const clean = plainLine(raw, maxChars + 1);
    if (clean === '') return { ok: false, reason: 'EMPTY' };
    if (Array.from(clean).length > maxChars) return { ok: false, reason: 'TOO_LONG' };
    out.push(clean);
  }
  return { ok: true, values: out };
}

/** Fail-closed deterministic validator for `mail.thread_summary` model output. */
export function validateMailThreadSummaryOutput(
  output: MailThreadSummaryModelOut | null,
  nonce?: string,
): MailThreadSummaryValidation {
  if (!output) return { kind: 'refused', reason: 'EMPTY', tainted: true };

  if (hasMailPromptOrControlLeak(output.summary, nonce)) {
    return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
  }
  if (hasMailInjectionPayload(output.summary, { nonce, checkMoney: true })) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }
  const summary = plainLine(output.summary, MAIL_SUMMARY_OVERVIEW_MAX + 1);
  if (summary === '') return { kind: 'refused', reason: 'EMPTY', tainted: true };
  if (Array.from(summary).length > MAIL_SUMMARY_OVERVIEW_MAX) {
    return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
  }

  const bullets = validateStringList(output.bullets, MAIL_SUMMARY_BULLETS_MAX, MAIL_SUMMARY_BULLET_CHARS_MAX, nonce);
  if (!bullets.ok) return { kind: 'refused', reason: bullets.reason, tainted: true };
  if (bullets.values.length === 0) return { kind: 'refused', reason: 'EMPTY', tainted: true };

  const keyDecisions = validateStringList(
    output.keyDecisions,
    MAIL_SUMMARY_DECISIONS_MAX,
    MAIL_SUMMARY_DECISION_CHARS_MAX,
    nonce,
  );
  if (!keyDecisions.ok) return { kind: 'refused', reason: keyDecisions.reason, tainted: true };

  const openQuestions = validateStringList(
    output.openQuestions,
    MAIL_SUMMARY_QUESTIONS_MAX,
    MAIL_SUMMARY_QUESTION_CHARS_MAX,
    nonce,
  );
  if (!openQuestions.ok) return { kind: 'refused', reason: openQuestions.reason, tainted: true };

  const nextSteps = validateStringList(
    output.nextSteps,
    MAIL_SUMMARY_NEXT_STEPS_MAX,
    MAIL_SUMMARY_NEXT_STEP_CHARS_MAX,
    nonce,
  );
  if (!nextSteps.ok) return { kind: 'refused', reason: nextSteps.reason, tainted: true };

  return {
    kind: 'ok',
    tainted: true,
    humanApprovalRequired: true,
    data: {
      summary,
      bullets: bullets.values,
      keyDecisions: keyDecisions.values,
      openQuestions: openQuestions.values,
      nextSteps: nextSteps.values,
      tainted: true,
      humanApprovalRequired: true,
    },
  };
}

/** Deterministic AI-off metadata summary (never echoes raw untrusted email body or poisoned headers). */
export function buildFallbackMailThreadSummary(input: MailThreadSummaryInput): MailThreadSummaryData {
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const count = input.messages.length;
  const latest = count > 0 ? input.messages[count - 1]! : null;
  const latestDate = latest ? formatSafeIsoDate(latest.sentAtIso) : null;

  if (lang === 'en') {
    const summary =
      count === 0
        ? 'No messages available to summarize while AI is off.'
        : `Thread has ${count} message${count === 1 ? '' : 's'}${latestDate && latestDate !== 'unknown-date' ? `, latest on ${latestDate}` : ''}. Open the messages below to review details.`;
    return {
      summary,
      bullets: [
        count === 0
          ? 'Waiting for synced messages in this thread.'
          : `Synced ${count} message${count === 1 ? '' : 's'} in this thread.`,
      ],
      keyDecisions: [],
      openQuestions: [],
      nextSteps: count > 0 ? ['Review the latest message and reply if needed.'] : [],
      tainted: true,
      humanApprovalRequired: true,
    };
  }

  const summary =
    count === 0
      ? 'Chưa có thư nào trong chuỗi hội thoại để tóm tắt khi tắt AI.'
      : `Chuỗi email có ${count} thư${latestDate && latestDate !== 'unknown-date' ? `, cập nhật gần nhất ngày ${latestDate}` : ''}. Vui lòng mở trực tiếp các thư bên dưới để xem chi tiết.`;
  return {
    summary,
    bullets: [
      count === 0
        ? 'Đang chờ đồng bộ thư trong chuỗi hội thoại này.'
        : `Đã đồng bộ ${count} thư trong chuỗi email này.`,
    ],
    keyDecisions: [],
    openQuestions: [],
    nextSteps: count > 0 ? ['Đọc thư mới nhất và phản hồi nếu cần thiết.'] : [],
    tainted: true,
    humanApprovalRequired: true,
  };
}

/** Runs metered, tool-less `mail.thread_summary` with ADR-0018 cryptographic nonce fencing. */
export async function summarizeMailThread(
  config: AiConfig | null | undefined,
  input: MailThreadSummaryInput,
  options?: MailThreadSummaryOptions,
): Promise<MailThreadSummaryResult> {
  const resolvedConfig = assertMailAiConfig(config, 'mail.thread_summary', options?.aiEnabled);
  const built = buildMailThreadSummaryPrompt(input, options?.nonce);
  const hashes = {
    promptHash: hashPrompt({ system: built.system, prompt: built.prompt }),
    toolsetHash: EMPTY_TOOLSET_HASH,
  };

  try {
    const raw = options?.generator
      ? await metered(
          'mail.thread_summary',
          () => options.generator!(built),
          options.onUsage,
          undefined,
          undefined,
          hashes,
        )
      : await metered(
          'mail.thread_summary',
          () =>
            generateText({
              model: chatModel(resolvedConfig),
              output: Output.object({ schema: zMailThreadSummaryModelOut }),
              system: built.system,
              prompt: built.prompt,
              maxOutputTokens: MAIL_SUMMARY_MAX_OUTPUT_TOKENS,
              abortSignal: resolveMailAbortSignal(resolvedConfig, options?.abortSignal),
              ...(resolvedConfig.maxRetries === undefined ? {} : { maxRetries: resolvedConfig.maxRetries }),
            }),
          options?.onUsage,
          undefined,
          undefined,
          hashes,
        );

    const validated = validateMailThreadSummaryOutput(raw.output ?? null, built.nonce);
    if (validated.kind !== 'ok') return validated;
    return {
      kind: 'ok',
      data: validated.data,
      tainted: true,
      humanApprovalRequired: true,
      usage: {
        inputTokens: raw.usage.inputTokens ?? 0,
        outputTokens: raw.usage.outputTokens ?? 0,
      },
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError || error instanceof AiMeterMissingError) {
      throw error;
    }
    const info = classifyAiError(error);
    return {
      kind: 'error',
      reason: info.retryable ? 'TRANSIENT_ERROR' : 'FAILED',
      retryable: info.retryable,
      errorKind: info.kind,
      tainted: true,
    };
  }
}
