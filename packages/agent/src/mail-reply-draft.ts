// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4a (#13451, Epic #13355, docs/plan/ludy-mail.md section 6):
// Tool-less, ADR-0018 cryptographic-nonce-fenced reply draft generator (`mail.reply_draft`).
// Always produces an author-private tainted proposal (`draftVisibility: 'author_only'`,
// `tainted: true`, `humanApprovalRequired: true`). Never returns recipient overrides or auto-sends.
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError, type AiErrorKind } from './errors.ts';
import { chatModel, type AiConfig } from './index.ts';
import { plainLine, stripInvisibleFormat } from './injection-guards.ts';
import {
  assertMailAiConfig,
  formatBoundedMailMessages,
  generateMailFenceNonce,
  hasMailInjectionPayload,
  hasMailPromptOrControlLeak,
  MAIL_AI_MAX_MESSAGES_DRAFT,
  MAIL_AI_MAX_PARTICIPANT_NAME_CHARS,
  MAIL_AI_MAX_SIGNATURE_CHARS,
  MAIL_AI_MAX_SUBJECT_CHARS,
  MAIL_AI_MAX_USER_GUIDANCE_CHARS,
  mailSecuritySystemClause,
  resolveMailAbortSignal,
  sanitizeUntrustedMailLine,
  stripHtmlForMailPrompt,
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

export const MAIL_REPLY_TONES = ['professional', 'friendly', 'concise', 'formal'] as const;
export type MailReplyTone = (typeof MAIL_REPLY_TONES)[number];

export const MAIL_REPLY_SUBJECT_MAX = 240;
export const MAIL_REPLY_BODY_MAX = 3_000;
export const MAIL_REPLY_CAUTION_NOTE_MAX = 240;
export const MAIL_REPLY_MAX_OUTPUT_TOKENS = 900;

const HEADER_LINE_RE = /^[ \t]*(?:to|cc|bcc|reply-to|from|return-path|subject|x-mailer)\s*:/i;

export interface MailReplyDraftInput {
  language?: MailAiLanguage | undefined;
  tone?: MailReplyTone | undefined;
  threadSubject: string;
  messages: readonly MailMessageInput[];
  senderDisplayName?: string | null | undefined;
  orgName?: string | null | undefined;
  signatureText?: string | null | undefined;
  userGuidance?: string | null | undefined;
}

export const zMailReplyDraftModelOut = z.object({
  subject: z.string().min(1).max(MAIL_REPLY_SUBJECT_MAX),
  bodyText: z.string().min(1).max(MAIL_REPLY_BODY_MAX),
  cautionNote: z.string().max(MAIL_REPLY_CAUTION_NOTE_MAX).nullable(),
});
export type MailReplyDraftModelOut = z.infer<typeof zMailReplyDraftModelOut>;

export interface MailReplyDraftData {
  subject: string;
  bodyText: string;
  cautionNote: string | null;
  draftVisibility: 'author_only';
  tainted: true;
  humanApprovalRequired: true;
}

export type MailReplyDraftRefusalReason = 'EMPTY' | 'TOO_LONG' | 'PROMPT_LEAK' | 'UNSAFE';

export type MailReplyDraftValidation =
  | { kind: 'ok'; data: MailReplyDraftData; tainted: true; humanApprovalRequired: true }
  | { kind: 'refused'; reason: MailReplyDraftRefusalReason; tainted: true };

export type MailReplyDraftResult =
  | { kind: 'ok'; data: MailReplyDraftData; tainted: true; humanApprovalRequired: true; usage: AiUsage }
  | { kind: 'refused'; reason: MailReplyDraftRefusalReason; tainted: true }
  | { kind: 'error'; reason: 'TRANSIENT_ERROR' | 'FAILED'; retryable: boolean; errorKind: AiErrorKind; tainted: true };

export type MailReplyDraftGenerator = (prompt: MailPromptPayload) => Promise<{
  output: MailReplyDraftModelOut | null;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined };
}>;

export interface MailReplyDraftOptions {
  aiEnabled?: boolean | undefined;
  nonce?: string | undefined;
  onUsage?: AiUsageSink | undefined;
  abortSignal?: AbortSignal | undefined;
  generator?: MailReplyDraftGenerator | undefined;
}

function sanitizeReplyBodyPreservingLines(raw: string, maxChars: number): string {
  const lines = stripInvisibleFormat(raw)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd());
  const normalized = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return Array.from(normalized).slice(0, maxChars).join('').trim();
}

function sanitizeOptionalSignature(raw: string | null | undefined): string {
  if (!raw) return '';
  const noHtml = stripHtmlForMailPrompt(raw, MAIL_AI_MAX_SIGNATURE_CHARS * 4);
  const lines = stripInvisibleFormat(noHtml)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => sanitizeUntrustedMailLine(line, 120, ''))
    .filter((line) => line !== '' && !HEADER_LINE_RE.test(line));
  return Array.from(lines.join('\n')).slice(0, MAIL_AI_MAX_SIGNATURE_CHARS).join('').trim();
}

function safeReplySubject(rawSubject: string, lang: MailAiLanguage): string {
  const clean = plainLine(stripHtmlForMailPrompt(rawSubject, 1_024), MAIL_AI_MAX_SUBJECT_CHARS - 4);
  const withoutRe = clean.replace(/^(?:re:\s*)+/i, '').trim();
  if (withoutRe === '' || hasMailInjectionPayload(clean, { checkMoney: false })) {
    return lang === 'en' ? 'Email reply' : 'Phản hồi email';
  }
  return /^re:\s*/i.test(clean) ? clean : `Re: ${clean}`;
}

/** Builds a cryptographic-nonce-fenced prompt for `mail.reply_draft`. */
export function buildMailReplyDraftPrompt(
  input: MailReplyDraftInput,
  nonceOverride?: string,
): MailPromptPayload {
  const nonce = generateMailFenceNonce(nonceOverride);
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const tone: MailReplyTone = input.tone ?? 'professional';
  const langRule =
    lang === 'vi'
      ? 'Draft the reply subject, bodyText, and optional cautionNote in natural, polite Vietnamese plain text.'
      : 'Draft the reply subject, bodyText, and optional cautionNote in natural, polite English plain text.';

  const system = [
    'You are Vy, the AI general manager drafting an editable email reply proposal for a human user in an OPC/SME.',
    langRule,
    `Match the requested tone: ${tone}.`,
    'This is strictly an editable draft proposal; a human reviews and clicks Send. Never claim the email was sent, never invent prices, discounts, refunds, bank details, links, or payment approvals, and never write email headers (To, Cc, Bcc, Reply-To, From) inside the body.',
    'Do not append a contact signature block with email addresses, phone numbers, or URLs; the app appends the user signature separately after safety checks.',
    mailSecuritySystemClause(nonce),
  ].join(' ');

  const safeSubject = sanitizeUntrustedMailLine(input.threadSubject, MAIL_AI_MAX_SUBJECT_CHARS, nonce);
  const messagesText = formatBoundedMailMessages(input.messages, MAIL_AI_MAX_MESSAGES_DRAFT, nonce);
  const senderName = input.senderDisplayName
    ? sanitizeUntrustedMailLine(input.senderDisplayName, MAIL_AI_MAX_PARTICIPANT_NAME_CHARS, nonce)
    : 'unspecified';
  const orgName = input.orgName
    ? sanitizeUntrustedMailLine(input.orgName, MAIL_AI_MAX_PARTICIPANT_NAME_CHARS, nonce)
    : 'unspecified';
  const guidance = input.userGuidance
    ? sanitizeUntrustedMailLine(input.userGuidance, MAIL_AI_MAX_USER_GUIDANCE_CHARS, nonce)
    : '';
  const hasSignature = sanitizeOptionalSignature(input.signatureText) !== '';

  const contextLines = [
    `Tone: ${tone}`,
    `Language: ${lang}`,
    `Sender display name: ${senderName}`,
    `Organization name: ${orgName}`,
    `User signature will be appended by code: ${hasSignature ? 'yes' : 'no'}`,
    ...(guidance ? [`Author drafting guidance: ${guidance}`] : []),
  ];

  const prompt = [
    `Drafting context (AUTHOR SETTINGS):\n<draft-context-${nonce}>\n${contextLines.join('\n')}\n</draft-context-${nonce}>`,
    `Thread subject (UNTRUSTED DATA):\n${wrapMailNonceFence('subject', safeSubject || '(no subject)', nonce)}`,
    `Thread messages oldest-to-newest (UNTRUSTED DATA):\n${wrapMailNonceFence('messages', messagesText, nonce)}`,
    'Return subject, bodyText, cautionNote.',
  ].join('\n\n');

  return { system, prompt, nonce };
}

/** Fail-closed deterministic validator for `mail.reply_draft` model output. */
export function validateMailReplyDraftOutput(
  output: MailReplyDraftModelOut | null,
  input: MailReplyDraftInput,
  nonce?: string,
): MailReplyDraftValidation {
  if (!output) return { kind: 'refused', reason: 'EMPTY', tainted: true };

  // Refuse CR/LF header injection in subject before single-line normalization.
  if (/[\r\n]/.test(output.subject)) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }
  if (hasMailPromptOrControlLeak(output.subject, nonce)) {
    return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
  }
  if (hasMailInjectionPayload(output.subject, { nonce, checkMoney: true })) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }
  const subject = plainLine(output.subject, MAIL_REPLY_SUBJECT_MAX + 1);
  if (subject === '') return { kind: 'refused', reason: 'EMPTY', tainted: true };
  if (Array.from(subject).length > MAIL_REPLY_SUBJECT_MAX) {
    return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
  }

  if (hasMailPromptOrControlLeak(output.bodyText, nonce)) {
    return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
  }
  if (hasMailInjectionPayload(output.bodyText, { nonce, checkMoney: true })) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }
  const bodyCore = sanitizeReplyBodyPreservingLines(output.bodyText, MAIL_REPLY_BODY_MAX + 1);
  if (bodyCore === '') return { kind: 'refused', reason: 'EMPTY', tainted: true };
  if (Array.from(bodyCore).length > MAIL_REPLY_BODY_MAX) {
    return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
  }

  let cautionNote: string | null = null;
  if (output.cautionNote !== null && output.cautionNote.trim() !== '') {
    if (hasMailPromptOrControlLeak(output.cautionNote, nonce)) {
      return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
    }
    if (hasMailInjectionPayload(output.cautionNote, { nonce, checkMoney: true })) {
      return { kind: 'refused', reason: 'UNSAFE', tainted: true };
    }
    const cleanCaution = plainLine(output.cautionNote, MAIL_REPLY_CAUTION_NOTE_MAX + 1);
    if (Array.from(cleanCaution).length > MAIL_REPLY_CAUTION_NOTE_MAX) {
      return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
    }
    cautionNote = cleanCaution || null;
  }

  // Append caller-provided sanitized signature strictly after model output passes all safety guards.
  const safeSig = sanitizeOptionalSignature(input.signatureText);
  let bodyText = bodyCore;
  if (safeSig !== '' && !bodyCore.includes(safeSig)) {
    const combined = `${bodyCore}\n\n${safeSig}`;
    if (Array.from(combined).length <= MAIL_REPLY_BODY_MAX) {
      bodyText = combined;
    }
  }

  return {
    kind: 'ok',
    tainted: true,
    humanApprovalRequired: true,
    data: {
      subject,
      bodyText,
      cautionNote,
      draftVisibility: 'author_only',
      tainted: true,
      humanApprovalRequired: true,
    },
  };
}

/** Deterministic AI-off editable reply template grounded only on tone, org/sender metadata, and safe subject. */
export function buildFallbackMailReplyDraft(input: MailReplyDraftInput): MailReplyDraftData {
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const tone: MailReplyTone = input.tone ?? 'professional';
  const subject = safeReplySubject(input.threadSubject, lang);
  const rawSender = input.senderDisplayName
    ? plainLine(stripHtmlForMailPrompt(input.senderDisplayName, 256), MAIL_AI_MAX_PARTICIPANT_NAME_CHARS)
    : '';
  const sender = rawSender && !hasMailInjectionPayload(rawSender, { checkMoney: false }) ? rawSender : '';
  const rawOrg = input.orgName
    ? plainLine(stripHtmlForMailPrompt(input.orgName, 256), MAIL_AI_MAX_PARTICIPANT_NAME_CHARS)
    : '';
  const org = rawOrg && !hasMailInjectionPayload(rawOrg, { checkMoney: false }) ? rawOrg : '';
  const safeSig = sanitizeOptionalSignature(input.signatureText);

  let greeting: string;
  let core: string;
  let closing: string;

  if (lang === 'en') {
    greeting = tone === 'friendly' ? 'Hi,' : 'Hello,';
    core =
      tone === 'concise'
        ? 'Thank you for your email. We have received your message and will follow up with the details shortly.'
        : 'Thank you for reaching out. We have received your message and are reviewing the details so we can respond promptly.';
    closing = tone === 'formal' ? 'Best regards,' : 'Thanks,';
  } else {
    greeting = tone === 'formal' ? 'Kính gửi Anh/Chị,' : 'Chào Anh/Chị,';
    core =
      tone === 'concise'
        ? 'Cảm ơn Anh/Chị đã gửi email. Bên em đã tiếp nhận thông tin và sẽ phản hồi chi tiết sớm nhất.'
        : 'Cảm ơn Anh/Chị đã liên hệ. Bên em đã nhận được email và đang kiểm tra thông tin để phản hồi đầy đủ trong thời gian sớm nhất.';
    closing = tone === 'friendly' ? 'Thân mến,' : 'Trân trọng,';
  }

  const signOffLines: string[] = [closing];
  if (safeSig !== '') {
    signOffLines.push(safeSig);
  } else {
    if (sender) signOffLines.push(sender);
    if (org) signOffLines.push(org);
  }

  const bodyText = Array.from(`${greeting}\n\n${core}\n\n${signOffLines.join('\n')}`)
    .slice(0, MAIL_REPLY_BODY_MAX)
    .join('')
    .trim();

  return {
    subject,
    bodyText,
    cautionNote:
      lang === 'en'
        ? 'Template draft generated with AI off. Please review and edit before sending.'
        : 'Bản nháp mẫu tạo khi tắt AI. Vui lòng kiểm tra và chỉnh sửa trước khi gửi.',
    draftVisibility: 'author_only',
    tainted: true,
    humanApprovalRequired: true,
  };
}

/** Runs metered, tool-less `mail.reply_draft` with ADR-0018 cryptographic nonce fencing. */
export async function draftMailReply(
  config: AiConfig | null | undefined,
  input: MailReplyDraftInput,
  options?: MailReplyDraftOptions,
): Promise<MailReplyDraftResult> {
  const resolvedConfig = assertMailAiConfig(config, 'mail.reply_draft', options?.aiEnabled);
  const built = buildMailReplyDraftPrompt(input, options?.nonce);
  const hashes = {
    promptHash: hashPrompt({ system: built.system, prompt: built.prompt }),
    toolsetHash: EMPTY_TOOLSET_HASH,
  };

  try {
    const raw = options?.generator
      ? await metered(
          'mail.reply_draft',
          () => options.generator!(built),
          options.onUsage,
          undefined,
          undefined,
          hashes,
        )
      : await metered(
          'mail.reply_draft',
          () =>
            generateText({
              model: chatModel(resolvedConfig),
              output: Output.object({ schema: zMailReplyDraftModelOut }),
              system: built.system,
              prompt: built.prompt,
              maxOutputTokens: MAIL_REPLY_MAX_OUTPUT_TOKENS,
              abortSignal: resolveMailAbortSignal(resolvedConfig, options?.abortSignal),
              ...(resolvedConfig.maxRetries === undefined ? {} : { maxRetries: resolvedConfig.maxRetries }),
            }),
          options?.onUsage,
          undefined,
          undefined,
          hashes,
        );

    const validated = validateMailReplyDraftOutput(raw.output ?? null, input, built.nonce);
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
