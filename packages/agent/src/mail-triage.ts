// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4a (#13451, Epic #13355, docs/plan/ludy-mail.md section 6):
// Tool-less, ADR-0018 cryptographic-nonce-fenced email triage, action-item extraction,
// invoice-attachment flagging, and cross-app link suggestions (`mail.triage_and_extract`).
// All outputs are strictly tainted (`tainted: true`, `humanApprovalRequired: true`).
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { classifyAiError, type AiErrorKind } from './errors.ts';
import { chatModel, type AiConfig } from './index.ts';
import { plainLine } from './injection-guards.ts';
import {
  assertMailAiConfig,
  detectInvoiceAttachmentCandidates,
  formatBoundedMailMessages,
  generateMailFenceNonce,
  hasMailInjectionPayload,
  hasMailPromptOrControlLeak,
  isValidIsoCalendarDate,
  MAIL_AI_MAX_ATTACHMENTS,
  MAIL_AI_MAX_ATTACHMENT_NAME_CHARS,
  MAIL_AI_MAX_CANDIDATE_LINKS,
  MAIL_AI_MAX_MESSAGES_TRIAGE,
  MAIL_AI_MAX_SUBJECT_CHARS,
  mailSecuritySystemClause,
  resolveMailAbortSignal,
  sanitizeUntrustedMailLine,
  wrapMailNonceFence,
  type MailAiLanguage,
  type MailAttachmentInput,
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

export const MAIL_TRIAGE_PRIORITIES = ['urgent', 'action_needed', 'fyi', 'newsletter'] as const;
export type MailTriagePriority = (typeof MAIL_TRIAGE_PRIORITIES)[number];

export const MAIL_TRIAGE_CATEGORIES = [
  'customer',
  'supplier',
  'invoice',
  'internal',
  'newsletter',
  'other',
] as const;
export type MailTriageCategory = (typeof MAIL_TRIAGE_CATEGORIES)[number];

export const MAIL_TRIAGE_INTENTS = [
  'inquiry',
  'quote_request',
  'invoice_payment',
  'order_support',
  'scheduling',
  'approval_request',
  'status_update',
  'marketing_newsletter',
  'other',
] as const;
export type MailTriageIntent = (typeof MAIL_TRIAGE_INTENTS)[number];

export const MAIL_TRIAGE_CROSS_APP_KINDS = [
  'crm_contact',
  'crm_deal',
  'teamwork_task',
  'finance_invoice',
] as const;
export type MailTriageCrossAppKind = (typeof MAIL_TRIAGE_CROSS_APP_KINDS)[number];

export const MAIL_TRIAGE_REASON_MAX = 240;
export const MAIL_TRIAGE_ACTION_ITEMS_MAX = 5;
export const MAIL_TRIAGE_ACTION_TITLE_MAX = 160;
export const MAIL_TRIAGE_ACTION_OWNER_MAX = 80;
export const MAIL_TRIAGE_SUGGESTED_LINKS_MAX = 4;
export const MAIL_TRIAGE_LINK_LABEL_MAX = 120;
export const MAIL_TRIAGE_LINK_REASON_MAX = 180;
export const MAIL_TRIAGE_MAX_OUTPUT_TOKENS = 700;

const ALLOWED_PRIORITIES = new Set<string>(MAIL_TRIAGE_PRIORITIES);
const ALLOWED_CATEGORIES = new Set<string>(MAIL_TRIAGE_CATEGORIES);
const ALLOWED_INTENTS = new Set<string>(MAIL_TRIAGE_INTENTS);
const ALLOWED_LINK_KINDS = new Set<string>(MAIL_TRIAGE_CROSS_APP_KINDS);

export interface MailTriageCandidateLink {
  kind: MailTriageCrossAppKind;
  id: string;
  label: string;
}

export interface MailTriageInput {
  language?: MailAiLanguage | undefined;
  threadSubject: string;
  messages: readonly MailMessageInput[];
  attachments?: readonly MailAttachmentInput[] | undefined;
  candidateLinks?: readonly MailTriageCandidateLink[] | undefined;
  hasListUnsubscribeHeader?: boolean | undefined;
}

export const zMailTriageModelOut = z.object({
  priority: z.enum(MAIL_TRIAGE_PRIORITIES),
  category: z.enum(MAIL_TRIAGE_CATEGORIES),
  intent: z.enum(MAIL_TRIAGE_INTENTS),
  reason: z.string().min(1).max(MAIL_TRIAGE_REASON_MAX),
  actionItems: z
    .array(
      z.object({
        title: z.string().min(1).max(MAIL_TRIAGE_ACTION_TITLE_MAX),
        dueDate: z.string().nullable(),
        ownerHint: z.string().max(MAIL_TRIAGE_ACTION_OWNER_MAX).nullable(),
      }),
    )
    .max(MAIL_TRIAGE_ACTION_ITEMS_MAX),
  invoiceAttachmentNames: z
    .array(z.string().min(1).max(MAIL_AI_MAX_ATTACHMENT_NAME_CHARS))
    .max(MAIL_AI_MAX_ATTACHMENTS),
  suggestedLinks: z
    .array(
      z.object({
        kind: z.enum(MAIL_TRIAGE_CROSS_APP_KINDS),
        targetId: z.string().nullable(),
        label: z.string().min(1).max(MAIL_TRIAGE_LINK_LABEL_MAX),
        reason: z.string().min(1).max(MAIL_TRIAGE_LINK_REASON_MAX),
      }),
    )
    .max(MAIL_TRIAGE_SUGGESTED_LINKS_MAX),
});
export type MailTriageModelOut = z.infer<typeof zMailTriageModelOut>;

export interface MailTriageActionItem {
  title: string;
  dueDate: string | null;
  ownerHint: string | null;
}

export interface MailTriageSuggestedLink {
  kind: MailTriageCrossAppKind;
  targetId: string | null;
  label: string;
  reason: string;
}

export interface MailTriageData {
  priority: MailTriagePriority;
  category: MailTriageCategory;
  intent: MailTriageIntent;
  reason: string;
  actionItems: MailTriageActionItem[];
  invoiceAttachmentNames: string[];
  suggestedLinks: MailTriageSuggestedLink[];
  tainted: true;
  humanApprovalRequired: true;
}

export type MailTriageRefusalReason =
  | 'EMPTY'
  | 'TOO_LONG'
  | 'PROMPT_LEAK'
  | 'UNSAFE'
  | 'INVALID_LINK'
  | 'INVALID_ATTACHMENT';

export type MailTriageValidation =
  | { kind: 'ok'; data: MailTriageData; tainted: true; humanApprovalRequired: true }
  | { kind: 'refused'; reason: MailTriageRefusalReason; tainted: true };

export type MailTriageResult =
  | { kind: 'ok'; data: MailTriageData; tainted: true; humanApprovalRequired: true; usage: AiUsage }
  | { kind: 'refused'; reason: MailTriageRefusalReason; tainted: true }
  | { kind: 'error'; reason: 'TRANSIENT_ERROR' | 'FAILED'; retryable: boolean; errorKind: AiErrorKind; tainted: true };

export type MailTriageGenerator = (prompt: MailPromptPayload) => Promise<{
  output: MailTriageModelOut | null;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined };
}>;

export interface MailTriageOptions {
  aiEnabled?: boolean | undefined;
  nonce?: string | undefined;
  onUsage?: AiUsageSink | undefined;
  abortSignal?: AbortSignal | undefined;
  generator?: MailTriageGenerator | undefined;
}

function collectUniqueAttachments(input: MailTriageInput, nonce = ''): MailAttachmentInput[] {
  const all: MailAttachmentInput[] = [...(input.attachments ?? [])];
  for (const msg of input.messages.slice(-MAIL_AI_MAX_MESSAGES_TRIAGE)) {
    if (msg.attachments) all.push(...msg.attachments);
  }
  const seen = new Set<string>();
  const unique: MailAttachmentInput[] = [];
  for (const att of all) {
    const clean = sanitizeUntrustedMailLine(att.filename, MAIL_AI_MAX_ATTACHMENT_NAME_CHARS, nonce);
    if (clean === '') continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...att, filename: clean });
    if (unique.length >= MAIL_AI_MAX_ATTACHMENTS) break;
  }
  return unique;
}

function collectAllowedAttachmentMap(input: MailTriageInput, nonce = ''): Map<string, string> {
  const map = new Map<string, string>();
  for (const att of collectUniqueAttachments(input, nonce)) {
    map.set(att.filename.toLowerCase(), att.filename);
  }
  return map;
}

/** Builds a cryptographic-nonce-fenced prompt for `mail.triage_and_extract`. */
export function buildMailTriagePrompt(input: MailTriageInput, nonceOverride?: string): MailPromptPayload {
  const nonce = generateMailFenceNonce(nonceOverride);
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const langRule =
    lang === 'vi'
      ? 'Write reason, action item titles, owner hints, and link labels/reasons in concise, natural Vietnamese plain text.'
      : 'Write reason, action item titles, owner hints, and link labels/reasons in concise, natural English plain text.';

  const system = [
    'You are Vy, the AI general manager triaging business emails for an OPC/SME in Vietnam.',
    langRule,
    'Classify priority (urgent, action_needed, fyi, newsletter), category (customer, supplier, invoice, internal, newsletter, other), and intent.',
    `Extract at most ${MAIL_TRIAGE_ACTION_ITEMS_MAX} clear action items with optional YYYY-MM-DD due dates (only if a concrete date is stated; else null).`,
    'For invoiceAttachmentNames, copy filenames verbatim ONLY from the listed attachments that look like invoices or receipts.',
    'For suggestedLinks, copy targetId verbatim ONLY from the Candidate Links allowlist when clearly matched; otherwise set targetId to null for advisory suggestions.',
    mailSecuritySystemClause(nonce),
  ].join(' ');

  const safeSubject = sanitizeUntrustedMailLine(input.threadSubject, MAIL_AI_MAX_SUBJECT_CHARS, nonce);
  const messagesText = formatBoundedMailMessages(input.messages, MAIL_AI_MAX_MESSAGES_TRIAGE, nonce);

  const attachmentLines: string[] = [];
  for (const att of collectUniqueAttachments(input, nonce)) {
    const ct = att.contentType ? sanitizeUntrustedMailLine(att.contentType, 80, nonce) : 'unknown';
    attachmentLines.push(`- ${att.filename} (${ct})`);
  }

  const candidateLines = (input.candidateLinks ?? [])
    .slice(0, MAIL_AI_MAX_CANDIDATE_LINKS)
    .map(
      (c) =>
        `- kind=${c.kind} | id=${plainLine(c.id, 64)} | label=${sanitizeUntrustedMailLine(c.label, MAIL_TRIAGE_LINK_LABEL_MAX, nonce)}`,
    );

  const sections = [
    `Metadata: listUnsubscribeHeader=${input.hasListUnsubscribeHeader === true ? 'true' : 'false'}`,
    `Thread subject (UNTRUSTED DATA):\n${wrapMailNonceFence('subject', safeSubject || '(no subject)', nonce)}`,
    `Thread messages (UNTRUSTED DATA):\n${wrapMailNonceFence('messages', messagesText, nonce)}`,
    `Attachments allowlist (UNTRUSTED FILENAMES):\n${wrapMailNonceFence('attachments', attachmentLines.length > 0 ? attachmentLines.join('\n') : '(none)', nonce)}`,
    `Verified candidate cross-app links (copy targetId verbatim only when matching):\n${wrapMailNonceFence('candidates', candidateLines.length > 0 ? candidateLines.join('\n') : '- none', nonce)}`,
    'Return priority, category, intent, reason, actionItems, invoiceAttachmentNames, suggestedLinks.',
  ];

  return { system, prompt: sections.join('\n\n'), nonce };
}

/** Fail-closed deterministic validator for `mail.triage_and_extract` model output. */
export function validateMailTriageOutput(
  output: MailTriageModelOut | null,
  input: MailTriageInput,
  nonce?: string,
): MailTriageValidation {
  if (!output) return { kind: 'refused', reason: 'EMPTY', tainted: true };

  if (
    !ALLOWED_PRIORITIES.has(output.priority) ||
    !ALLOWED_CATEGORIES.has(output.category) ||
    !ALLOWED_INTENTS.has(output.intent)
  ) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }

  if (
    output.actionItems.length > MAIL_TRIAGE_ACTION_ITEMS_MAX ||
    output.invoiceAttachmentNames.length > MAIL_AI_MAX_ATTACHMENTS ||
    output.suggestedLinks.length > MAIL_TRIAGE_SUGGESTED_LINKS_MAX
  ) {
    return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
  }

  if (hasMailPromptOrControlLeak(output.reason, nonce)) {
    return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
  }
  if (hasMailInjectionPayload(output.reason, { nonce, checkMoney: true })) {
    return { kind: 'refused', reason: 'UNSAFE', tainted: true };
  }
  const reason = plainLine(output.reason, MAIL_TRIAGE_REASON_MAX + 1);
  if (reason === '') return { kind: 'refused', reason: 'EMPTY', tainted: true };
  if (Array.from(reason).length > MAIL_TRIAGE_REASON_MAX) {
    return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
  }

  const actionItems: MailTriageActionItem[] = [];
  for (const item of output.actionItems) {
    if (hasMailPromptOrControlLeak(item.title, nonce)) {
      return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
    }
    if (hasMailInjectionPayload(item.title, { nonce, checkMoney: true })) {
      return { kind: 'refused', reason: 'UNSAFE', tainted: true };
    }
    const title = plainLine(item.title, MAIL_TRIAGE_ACTION_TITLE_MAX + 1);
    if (title === '') return { kind: 'refused', reason: 'EMPTY', tainted: true };
    if (Array.from(title).length > MAIL_TRIAGE_ACTION_TITLE_MAX) {
      return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
    }

    let ownerHint: string | null = null;
    if (item.ownerHint !== null && item.ownerHint.trim() !== '') {
      if (hasMailPromptOrControlLeak(item.ownerHint, nonce)) {
        return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
      }
      if (hasMailInjectionPayload(item.ownerHint, { nonce, checkMoney: true })) {
        return { kind: 'refused', reason: 'UNSAFE', tainted: true };
      }
      const cleanOwner = plainLine(item.ownerHint, MAIL_TRIAGE_ACTION_OWNER_MAX + 1);
      if (Array.from(cleanOwner).length > MAIL_TRIAGE_ACTION_OWNER_MAX) {
        return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
      }
      ownerHint = cleanOwner || null;
    }

    let dueDate: string | null = null;
    if (item.dueDate !== null && item.dueDate.trim() !== '') {
      const trimmedDate = item.dueDate.trim();
      if (hasMailPromptOrControlLeak(trimmedDate, nonce)) {
        return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
      }
      if (hasMailInjectionPayload(trimmedDate, { nonce, checkMoney: false })) {
        return { kind: 'refused', reason: 'UNSAFE', tainted: true };
      }
      if (isValidIsoCalendarDate(trimmedDate)) {
        dueDate = trimmedDate;
      }
    }

    actionItems.push({ title, dueDate, ownerHint });
  }

  const allowedAttachments = collectAllowedAttachmentMap(input, nonce);
  const invoiceAttachmentNames: string[] = [];
  const seenInv = new Set<string>();
  for (const rawName of output.invoiceAttachmentNames) {
    if (hasMailPromptOrControlLeak(rawName, nonce)) {
      return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
    }
    const cleanName = plainLine(rawName, MAIL_AI_MAX_ATTACHMENT_NAME_CHARS + 1);
    if (Array.from(cleanName).length > MAIL_AI_MAX_ATTACHMENT_NAME_CHARS) {
      return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
    }
    const matched = allowedAttachments.get(cleanName.toLowerCase());
    if (!matched) {
      return { kind: 'refused', reason: 'INVALID_ATTACHMENT', tainted: true };
    }
    const key = matched.toLowerCase();
    if (!seenInv.has(key)) {
      seenInv.add(key);
      invoiceAttachmentNames.push(matched);
    }
  }

  const allowedCandidateKeys = new Set<string>();
  for (const candidate of (input.candidateLinks ?? []).slice(0, MAIL_AI_MAX_CANDIDATE_LINKS)) {
    const cleanId = plainLine(candidate.id, 64);
    if (cleanId !== '') allowedCandidateKeys.add(`${candidate.kind}:${cleanId}`);
  }

  const suggestedLinks: MailTriageSuggestedLink[] = [];
  const seenLinks = new Set<string>();
  for (const link of output.suggestedLinks) {
    if (!ALLOWED_LINK_KINDS.has(link.kind)) {
      return { kind: 'refused', reason: 'INVALID_LINK', tainted: true };
    }
    if (hasMailPromptOrControlLeak(link.label, nonce) || hasMailPromptOrControlLeak(link.reason, nonce)) {
      return { kind: 'refused', reason: 'PROMPT_LEAK', tainted: true };
    }
    if (
      hasMailInjectionPayload(link.label, { nonce, checkMoney: true }) ||
      hasMailInjectionPayload(link.reason, { nonce, checkMoney: true })
    ) {
      return { kind: 'refused', reason: 'UNSAFE', tainted: true };
    }
    const label = plainLine(link.label, MAIL_TRIAGE_LINK_LABEL_MAX + 1);
    const linkReason = plainLine(link.reason, MAIL_TRIAGE_LINK_REASON_MAX + 1);
    if (label === '' || linkReason === '') {
      return { kind: 'refused', reason: 'EMPTY', tainted: true };
    }
    if (
      Array.from(label).length > MAIL_TRIAGE_LINK_LABEL_MAX ||
      Array.from(linkReason).length > MAIL_TRIAGE_LINK_REASON_MAX
    ) {
      return { kind: 'refused', reason: 'TOO_LONG', tainted: true };
    }

    let targetId: string | null = null;
    if (link.targetId !== null && link.targetId.trim() !== '') {
      const candidateId = link.targetId.trim();
      if (!allowedCandidateKeys.has(`${link.kind}:${candidateId}`)) {
        return { kind: 'refused', reason: 'INVALID_LINK', tainted: true };
      }
      targetId = candidateId;
    }

    const dedupeKey = `${link.kind}:${targetId ?? label.toLowerCase()}`;
    if (!seenLinks.has(dedupeKey)) {
      seenLinks.add(dedupeKey);
      suggestedLinks.push({ kind: link.kind, targetId, label, reason: linkReason });
    }
  }

  return {
    kind: 'ok',
    tainted: true,
    humanApprovalRequired: true,
    data: {
      priority: output.priority,
      category: output.category,
      intent: output.intent,
      reason,
      actionItems,
      invoiceAttachmentNames,
      suggestedLinks,
      tainted: true,
      humanApprovalRequired: true,
    },
  };
}

/** Deterministic AI-off fallback triage built strictly from metadata and attachment filenames (zero body echo). */
export function buildFallbackMailTriage(input: MailTriageInput): MailTriageData {
  const lang: MailAiLanguage = input.language === 'en' ? 'en' : 'vi';
  const invoiceAttachmentNames = detectInvoiceAttachmentCandidates(collectUniqueAttachments(input));

  if (input.hasListUnsubscribeHeader === true) {
    return {
      priority: 'newsletter',
      category: 'newsletter',
      intent: 'marketing_newsletter',
      reason:
        lang === 'vi'
          ? 'Email có tiêu đề hủy đăng ký bản tin, được xếp vào nhóm bản tin để xem sau.'
          : 'Email includes a list-unsubscribe header and was grouped as a newsletter.',
      actionItems: [],
      invoiceAttachmentNames,
      suggestedLinks: [],
      tainted: true,
      humanApprovalRequired: true,
    };
  }

  if (invoiceAttachmentNames.length > 0) {
    return {
      priority: 'action_needed',
      category: 'invoice',
      intent: 'invoice_payment',
      reason:
        lang === 'vi'
          ? 'Email có tệp đính kèm dạng hóa đơn hoặc chứng từ, cần người dùng kiểm tra trước khi đưa vào Tài chính.'
          : 'Email contains likely invoice or receipt attachments for human review before Finance intake.',
      actionItems: [
        {
          title:
            lang === 'vi'
              ? 'Kiểm tra tệp hóa đơn đính kèm và chuyển vào Tài chính nếu hợp lệ'
              : 'Review attached invoice file and forward to Finance if valid',
          dueDate: null,
          ownerHint: null,
        },
      ],
      invoiceAttachmentNames,
      suggestedLinks: [
        {
          kind: 'finance_invoice',
          targetId: null,
          label: lang === 'vi' ? 'Đưa tệp đính kèm vào Tài chính' : 'Send attachment to Finance',
          reason:
            lang === 'vi'
              ? 'Phát hiện tệp đính kèm có tên hoặc định dạng giống hóa đơn.'
              : 'Detected attachment filename or format matching an invoice or receipt.',
        },
      ],
      tainted: true,
      humanApprovalRequired: true,
    };
  }

  return {
    priority: 'fyi',
    category: 'other',
    intent: 'other',
    reason:
      lang === 'vi'
        ? 'Phân loại mặc định khi tắt AI; vui lòng đọc nội dung email để quyết định bước tiếp theo.'
        : 'Default classification with AI off; review the email directly to decide next steps.',
    actionItems: [],
    invoiceAttachmentNames: [],
    suggestedLinks: [],
    tainted: true,
    humanApprovalRequired: true,
  };
}

/** Runs metered, tool-less `mail.triage_and_extract` with ADR-0018 cryptographic nonce fencing. */
export async function triageAndExtractMail(
  config: AiConfig | null | undefined,
  input: MailTriageInput,
  options?: MailTriageOptions,
): Promise<MailTriageResult> {
  const resolvedConfig = assertMailAiConfig(config, 'mail.triage_and_extract', options?.aiEnabled);
  const built = buildMailTriagePrompt(input, options?.nonce);
  const hashes = {
    promptHash: hashPrompt({ system: built.system, prompt: built.prompt }),
    toolsetHash: EMPTY_TOOLSET_HASH,
  };

  try {
    const raw = options?.generator
      ? await metered(
          'mail.triage_and_extract',
          () => options.generator!(built),
          options.onUsage,
          undefined,
          undefined,
          hashes,
        )
      : await metered(
          'mail.triage_and_extract',
          () =>
            generateText({
              model: chatModel(resolvedConfig),
              output: Output.object({ schema: zMailTriageModelOut }),
              system: built.system,
              prompt: built.prompt,
              maxOutputTokens: MAIL_TRIAGE_MAX_OUTPUT_TOKENS,
              abortSignal: resolveMailAbortSignal(resolvedConfig, options?.abortSignal),
              ...(resolvedConfig.maxRetries === undefined ? {} : { maxRetries: resolvedConfig.maxRetries }),
            }),
          options?.onUsage,
          undefined,
          undefined,
          hashes,
        );

    const validated = validateMailTriageOutput(raw.output ?? null, input, built.nonce);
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
