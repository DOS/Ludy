// SPDX-License-Identifier: AGPL-3.0-only
// External Email API v1 edge helpers for /api/v1/email/* (#10368 Slice 1, #10369 Slice 2).
// Verifies Bearer ludy_ak_... unified org API keys via SHA-256 against ludy_kernel.api_key_authenticate,
// enforces org_app_on('email') + billing entitlements (opaque 404), scope separation (email:send, email:read, email:contacts),
// per-IP (120/min) + per-key (60/min) rate limits, Cache-Control: no-store, Idempotency-Key deduplication,
// deterministic transactional content linting (zero raw HTML, blocking UNSAFE_URL and PROMOTIONAL_IN_TRANSACTIONAL),
// verified org sender domain policy in production, O(1) per-org daily send cap enforcement,
// and contacts/consent/audience/sequence mutations with strict suppression refusal.
import { sql } from 'kysely';
import { z } from 'zod';
import { mapBillingQuotaPgError, resolveSoftHardQuota } from '@ludy/kernel';
import {
  EMAIL_API_BATCH_MAX_ITEMS,
  lintEmailContent,
  zEmailApiTags,
  zEmailBlocks,
  zEmailTemplateApiSlug,
  zEmailTemplateLocale,
  zId,
  zOrgApiKeyScope,
  type EmailApiTag,
  type EmailBlock,
  type EmailByoProvider,
  type EmailTemplateLocale,
  type EmailTemplateSlot,
  type OrgApiKeyScope,
} from '@ludy/kernel-contract';
import {
  DomainError,
  entitledTo,
  sha256Hex,
  type ErrorStatus,
  type Runtime,
} from '@ludy/kernel-runtime';
import {
  cleanHeaderText,
  effectiveSpfInclude,
  effectiveSpfOk,
  extractEmailTemplateVariables,
  marketingEligible,
  safeRenderedUrl,
  substituteFields,
} from '@ludy/mod-email';
import { isLocalUrl } from './config.ts';
import { EMAIL_API_V1_TEMPLATE } from './email-api-v1-mail.ts';
import type { SignBilling, SignTokenLimiterFn } from './sign-link.ts';

export const EMAIL_API_V1_IP_PER_MINUTE = 120;
export const EMAIL_API_V1_KEY_PER_MINUTE = 60;
export const EMAIL_API_V1_MAX_BODY_BYTES = 64 * 1024;
export const EMAIL_API_V1_BATCH_MAX_BODY_BYTES = 512 * 1024;
export const EMAIL_API_V1_CANCEL_MAX_BODY_BYTES = 4 * 1024;

const SUPPRESSION_SCOPES = ['all', 'marketing'] as const;
const SUPPRESSION_REASONS = ['hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure'] as const;
type EmailApiSuppressionScope = (typeof SUPPRESSION_SCOPES)[number];
type EmailApiSuppressionReason = (typeof SUPPRESSION_REASONS)[number];

const API_KEY_BEARER_RE = /^Bearer\s+(ludy_ak_[A-Za-z0-9_-]{32,64})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FROM_LOCAL_PART_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const VAR_KEY_RE = /^[a-zA-Z0-9_]{1,40}$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const RAW_HTML_ANGLE_RE = /[<>]/;
const PHONE_CHARS_RE = /^[+0-9() .-]+$/;
const CONSENT_ATTESTED_ORIGINS = [
  'front_desk',
  'trade_show',
  'paper_form',
  'phone_call',
  'checkout',
  'web_form',
  'api',
  'crm_sync',
  'other',
] as const;

interface RawAuthResult {
  status: 'unauthorized' | 'not_found' | 'ok';
  orgId?: string;
  orgSlug?: string;
  keyId?: string;
  keyPrefix?: string;
  scopes?: string[];
  createdBy?: string | null;
}

interface RawSendContextResult {
  status:
    | 'unauthorized'
    | 'not_found'
    | 'forbidden'
    | 'sender_domain_not_verified'
    | 'template_not_found'
    | 'template_not_published'
    | 'ok';
  orgId?: string;
  orgName?: string;
  orgSlug?: string;
  keyId?: string;
  apiDailySendCap?: number;
  senderDomain?: {
    id: string;
    domain: string;
    dkimSelector: string;
  } | null;
  template?: {
    id: string;
    apiSlug: string | null;
    slot: EmailTemplateSlot | null;
    locale: EmailTemplateLocale;
    version: number;
    subject: string;
    preheader: string;
    blocks: unknown;
  } | null;
}

interface RawSendResult {
  status:
    | 'unauthorized'
    | 'not_found'
    | 'forbidden'
    | 'idempotency_conflict'
    | 'api_sending_paused_health_guard'
    | 'daily_cap_exceeded'
    | 'error'
    | 'ok';
  code?: string;
  httpStatus?: number;
  message?: string;
  dailyCap?: number;
  reason?: string | null;
  pausedAt?: string | null;
  replayed?: boolean;
  response?: EmailApiV1SendResult;
}

interface RawMessageGetResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'message_not_found' | 'ok';
  message?: EmailApiV1MessageDetail;
}

interface RawMutationResult<T> {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'idempotency_conflict' | 'error' | 'ok';
  code?: string;
  httpStatus?: number;
  message?: string;
  replayed?: boolean;
  response?: T;
}

export interface EmailApiV1ContactUpsertResult {
  partyId: string;
  contactPointId: string;
  email: string | null;
  name: string | null;
  partyKind: 'person' | 'organization' | null;
  phone: string | null;
  created: boolean;
  contactPointCreated: boolean;
}

export interface EmailApiV1SubscriptionResult {
  subscriptionId: string;
  contactPointId: string;
  topicId: string;
  action: 'opt_in' | 'opt_out';
  basis: 'api' | 'double_opt_in';
  status: 'pending' | 'subscribed' | 'unsubscribed';
  eventId: string;
  confirmationQueued: boolean;
  confirmationMessageId: string | null;
}

export interface EmailApiV1AudienceMembersResult {
  audienceId: string;
  op: 'add' | 'remove';
  requested: number;
  changed: number;
  totalMembers: number;
}

export interface EmailApiV1SequenceEnrollResult {
  enrollmentId: string;
  sequenceId: string;
  contactPointId: string;
  status: string;
  currentStep: number;
  nextSendAt: string | null;
  enrolledAt: string;
  alreadyEnrolled: boolean;
}

export interface EmailApiV1SendResult {
  messageId: string;
  status: 'queued' | 'scheduled' | 'suppressed';
  suppressed: boolean;
  queuedAt: string;
  scheduledAt?: string | undefined;
  tags?: EmailApiTag[] | undefined;
}

export interface EmailApiV1BatchItemResult {
  index: number;
  id: string | null;
  status: 'queued' | 'scheduled' | 'suppressed' | 'error';
  error: { code: string; message: string } | null;
}

export interface EmailApiV1SendBatchResult {
  results: EmailApiV1BatchItemResult[];
  total: number;
  accepted: number;
  scheduled: number;
  suppressed: number;
  failed: number;
  queuedAt: string;
}

export interface EmailApiV1MessageCancelResult {
  id: string;
  status: 'cancelled';
  scheduledAt: string | null;
  cancelledAt: string;
}

export interface EmailApiV1SuppressionItem {
  id: string;
  recipientHashPrefix: string;
  scope: EmailApiSuppressionScope;
  reason: EmailApiSuppressionReason;
  createdAt: string;
}

export interface EmailApiV1SuppressionsListResult {
  suppressions: EmailApiV1SuppressionItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface EmailApiV1MessageEvent {
  kind: string;
  occurredAt: string;
}

export interface EmailApiV1MessageDetail {
  id: string;
  status: string;
  attempts: number;
  errorCode: string | null;
  createdAt: string;
  scheduledAt: string | null;
  sentAt: string | null;
  updatedAt: string;
  tags: EmailApiTag[];
  events: EmailApiV1MessageEvent[];
}

export interface EmailApiV1RuntimeConfig {
  publicUrl: string;
  mailProvider: 'smtp' | 'resend' | 'ses' | 'postmark';
  smtpFrom?: string | undefined;
}

export type EmailApiV1Outcome<T> =
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'forbidden'; requiredScope: OrgApiKeyScope; code?: string | undefined; message?: string | undefined }
  | { status: 'rate_limited'; retryAfterSeconds: number; code?: string | undefined; message?: string | undefined }
  | { status: 'ok'; data: T; replayed?: boolean | undefined };

const zVariableValue = z.union([z.string().max(4000), z.number().finite(), z.boolean()]);

const zVariablesMap = z
  .record(z.string(), zVariableValue)
  .superRefine((obj, ctx) => {
    const keys = Object.keys(obj);
    if (keys.length > 50) {
      ctx.addIssue({ code: 'custom', message: 'At most 50 template variables are allowed' });
      return;
    }
    for (const key of keys) {
      if (!VAR_KEY_RE.test(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Variable name "${key}" must match ^[a-zA-Z0-9_]{1,40}$`,
        });
      }
    }
  });

const zCommonSendFields = {
  to: z.email().max(320),
  fromDomain: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .transform((v) => v.toLowerCase().replace(/\.$/, ''))
    .refine((v) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(v), {
      message: 'fromDomain must be a valid domain name (for example, mail.example.com)',
    })
    .optional(),
  fromLocalPart: z
    .string()
    .trim()
    .toLowerCase()
    .regex(FROM_LOCAL_PART_RE, 'fromLocalPart must be 1 to 63 lowercase letters, digits, dots, underscores, or hyphens')
    .optional(),
  fromName: z.string().trim().min(1).max(120).optional(),
  replyTo: z.email().max(320).optional(),
  sendAt: z.iso.datetime({ offset: true }).optional(),
  tags: zEmailApiTags.optional(),
};

const zTemplateSendPayload = z
  .strictObject({
    ...zCommonSendFields,
    templateSlug: zEmailTemplateApiSlug.optional(),
    templateId: zId.optional(),
    variables: zVariablesMap.optional(),
  })
  .refine((v) => Boolean(v.templateSlug) !== Boolean(v.templateId), {
    message: 'Provide exactly one of templateSlug or templateId',
  });

const zInlineSendPayload = z
  .strictObject({
    ...zCommonSendFields,
    subject: z.string().trim().min(1).max(240),
    preheader: z.string().trim().max(240).optional(),
    locale: zEmailTemplateLocale.optional(),
    text: z.string().trim().min(1).max(20_000).optional(),
    blocks: zEmailBlocks.optional(),
  })
  .refine((v) => Boolean(v.text) !== Boolean(v.blocks), {
    message: 'Provide exactly one of text or blocks',
  });

type ParsedSendPayload =
  | ({ mode: 'template' } & z.infer<typeof zTemplateSendPayload>)
  | ({ mode: 'inline' } & z.infer<typeof zInlineSendPayload>);

function toErrorStatus(status: number | undefined): ErrorStatus {
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 413 ||
    status === 415 ||
    status === 422 ||
    status === 429 ||
    status === 500 ||
    status === 503
  ) {
    return status;
  }
  return 422;
}

// Pure, time-independent ISO-8601 format normalization so idempotency digests stay stable
// even when a caller retries after sendAt has passed. The future / 30-day window is enforced
// inside PostgreSQL only after the idempotency lookup confirms a fresh request.
function parseSendAtFormat(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new DomainError('INVALID_SEND_AT', 422, 'sendAt must be a valid ISO-8601 timestamp');
  }
  return new Date(ms).toISOString();
}

function hasInvalidPostgresJsonText(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000') || !value.isWellFormed();
  if (Array.isArray(value)) return value.some((item) => hasInvalidPostgresJsonText(item));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => k.includes('\u0000') || !k.isWellFormed() || hasInvalidPostgresJsonText(v),
    );
  }
  return false;
}

function sanitizePgJsonErrorMessage(message: string): string {
  let cleaned = message.replaceAll('\u0000', '').toWellFormed().trim();
  if (cleaned.length > 500) {
    const end = cleaned.charCodeAt(499) >= 0xd800 && cleaned.charCodeAt(499) <= 0xdbff ? 499 : 500;
    cleaned = cleaned.slice(0, end);
  }
  cleaned = cleaned.toWellFormed().trim();
  return cleaned.length > 0 ? cleaned : 'Invalid email item';
}

function normalizeTags(tags: readonly EmailApiTag[] | undefined): EmailApiTag[] {
  if (!tags || tags.length === 0) return [];
  return tags.map((tag) => ({ name: tag.name, value: tag.value }));
}

function parseSendPayload(rawBody: unknown): ParsedSendPayload {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object');
  }
  const obj = rawBody as Record<string, unknown>;
  if ('html' in obj) {
    throw new DomainError(
      'RAW_HTML_FORBIDDEN',
      422,
      'Raw HTML is not supported; use a published transactional template or structured text/blocks',
    );
  }
  const hasTemplateRef = 'templateSlug' in obj || 'templateId' in obj;
  const hasInlineContent = 'subject' in obj || 'text' in obj || 'blocks' in obj;
  if (hasTemplateRef && hasInlineContent) {
    throw new DomainError(
      'VALIDATION',
      422,
      'Cannot mix templateSlug/templateId with inline subject, text, or blocks',
    );
  }
  if (hasTemplateRef) {
    const parsed = zTemplateSendPayload.safeParse(obj);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid template send payload');
    }
    return { mode: 'template', ...parsed.data };
  }
  const parsed = zInlineSendPayload.safeParse(obj);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid email send payload');
  }
  return { mode: 'inline', ...parsed.data };
}

function substituteBlocks(
  blocks: readonly EmailBlock[],
  fields: Readonly<Record<string, string>>,
): EmailBlock[] {
  return blocks.map((block): EmailBlock => {
    switch (block.type) {
      case 'heading':
        return { ...block, text: substituteFields(block.text, fields) };
      case 'text':
        return { ...block, text: substituteFields(block.text, fields) };
      case 'button':
        return {
          ...block,
          label: substituteFields(block.label, fields),
          url: substituteFields(block.url, fields),
        };
      case 'image':
        return {
          ...block,
          url: substituteFields(block.url, fields),
          alt: substituteFields(block.alt, fields),
        };
      case 'divider':
        return block;
      case 'columns':
        return {
          ...block,
          columns: block.columns.map((col) => ({
            ...(col.heading !== undefined ? { heading: substituteFields(col.heading, fields) } : {}),
            text: substituteFields(col.text, fields),
          })),
        };
      case 'promo':
        return {
          ...block,
          ...(block.badge !== undefined ? { badge: substituteFields(block.badge, fields) } : {}),
          title: substituteFields(block.title, fields),
          body: substituteFields(block.body, fields),
          ...(block.buttonLabel !== undefined ? { buttonLabel: substituteFields(block.buttonLabel, fields) } : {}),
          ...(block.buttonUrl !== undefined ? { buttonUrl: substituteFields(block.buttonUrl, fields) } : {}),
        };
      case 'footer':
        return { ...block, text: substituteFields(block.text, fields) };
    }
  });
}

function splitInlineTextToBlocks(text: string): EmailBlock[] {
  const MAX_BLOCK_LEN = 5000;
  const blocks: EmailBlock[] = [];
  let remaining = text.trim();
  while (remaining.length > 0) {
    if (remaining.length <= MAX_BLOCK_LEN) {
      blocks.push({ type: 'text', text: remaining, tone: 'normal' });
      break;
    }
    let splitAt = remaining.lastIndexOf('\n\n', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = remaining.lastIndexOf('\n', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = remaining.lastIndexOf(' ', MAX_BLOCK_LEN);
    if (splitAt < 1) splitAt = MAX_BLOCK_LEN;
    const chunk = remaining.slice(0, splitAt).trim();
    if (chunk.length > 0) {
      blocks.push({ type: 'text', text: chunk, tone: 'normal' });
    }
    remaining = remaining.slice(splitAt).trimStart();
  }
  return blocks;
}

function findInvalidFinalBlockUrl(blocks: readonly EmailBlock[]): string | null {
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type === 'button') {
      if (safeRenderedUrl(block.url, ['https:', 'http:']) === '#') {
        return `blocks[${i}].url`;
      }
    } else if (block.type === 'image') {
      if (safeRenderedUrl(block.url, ['https:']) === '#') {
        return `blocks[${i}].url`;
      }
    } else if (block.type === 'promo' && block.buttonUrl) {
      if (safeRenderedUrl(block.buttonUrl, ['https:', 'http:']) === '#') {
        return `blocks[${i}].buttonUrl`;
      }
    }
  }
  return null;
}

function normalizeVariables(vars: Record<string, string | number | boolean> | undefined): Record<string, string> {
  if (!vars) return {};
  const sortedKeys = Object.keys(vars).sort();
  const out: Record<string, string> = {};
  for (const key of sortedKeys) {
    out[key] = String(vars[key]);
  }
  return out;
}

function extractEmailDomain(address: string | undefined): string | null {
  if (!address) return null;
  const match = /<([^>]+)>/.exec(address);
  const email = (match ? match[1] : address)!.trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at <= 0 || at >= email.length - 1) return null;
  const domain = email.slice(at + 1);
  return /^[a-z0-9.-]{1,120}$/.test(domain) ? domain : null;
}

function extractEmailAddress(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = /<([^>]+)>/.exec(raw);
  const email = (match ? match[1] : raw)!.trim().toLowerCase();
  const parsed = z.email().max(320).safeParse(email);
  return parsed.success ? parsed.data : null;
}

export function parseEmailApiKeyBearer(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  const match = API_KEY_BEARER_RE.exec(trimmed);
  if (!match) return null;
  const raw = match[1] as string;
  if (!raw.startsWith('ludy_ak_')) return null;
  return sha256Hex(raw);
}

async function authenticateEmailApiKey(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  requiredScope: OrgApiKeyScope,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'forbidden'; requiredScope: OrgApiKeyScope }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'ok'; keySha256: string; orgId: string; orgSlug: string; keyId: string }
> {
  const keySha256 = parseEmailApiKeyBearer(authHeader);
  if (!keySha256) return { status: 'unauthorized' };

  // Short-circuit already-throttled keys before touching Postgres or billing;
  // RateLimiter.peek never inserts unknown keys into buckets, preserving unknown-key spray isolation.
  const preDecision = peekLimitKey?.(keySha256);
  if (preDecision && !preDecision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: preDecision.retryAfterSeconds };
  }

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ auth: RawAuthResult | null }>`
      SELECT ludy_kernel.api_key_authenticate(${keySha256}, 'email') AS auth
    `.execute(db);
    return rows[0]?.auth ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status !== 'ok' || !row.orgId || !row.orgSlug || !row.keyId) return { status: 'not_found' };

  const decision = limitKey?.(keySha256);
  if (decision && !decision.allowed) {
    return { status: 'rate_limited', retryAfterSeconds: decision.retryAfterSeconds };
  }

  const entitlements = await billing.entitlements(row.orgId);
  if (!entitledTo(entitlements, 'email')) return { status: 'not_found' };

  const parsedScopes = Array.isArray(row.scopes)
    ? row.scopes.filter((s): s is OrgApiKeyScope => zOrgApiKeyScope.safeParse(s).success)
    : [];
  if (!parsedScopes.includes(requiredScope)) {
    return { status: 'forbidden', requiredScope };
  }

  return {
    status: 'ok',
    keySha256,
    orgId: row.orgId,
    orgSlug: row.orgSlug,
    keyId: row.keyId,
  };
}

export async function runEmailApiV1Send(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  idempotencyKeyHeader: string | undefined,
  rawBody: unknown,
  cfg: EmailApiV1RuntimeConfig,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1SendResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:send', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const idempotencyKey = (idempotencyKeyHeader ?? '').trim();
  if (idempotencyKey.length < 1 || idempotencyKey.length > 128 || CONTROL_CHAR_RE.test(idempotencyKey)) {
    throw new DomainError(
      'IDEMPOTENCY_KEY_REQUIRED',
      400,
      'Idempotency-Key header is required (1 to 128 printable characters)',
    );
  }

  const parsed = parseSendPayload(rawBody);
  const scheduledAt = parseSendAtFormat(parsed.sendAt);
  const tags = normalizeTags(parsed.tags);
  const toAddress = parsed.to.trim().toLowerCase();
  const replyTo = parsed.replyTo ? parsed.replyTo.trim().toLowerCase() : null;
  const fromLocalPart = parsed.fromLocalPart ?? 'noreply';
  const requestedFromDomain = parsed.fromDomain ?? null;
  const normalizedVars = parsed.mode === 'template' ? normalizeVariables(parsed.variables) : {};

  const ctxRow = await runtime.orgless(async (db) => {
    const templateSlug = parsed.mode === 'template' ? (parsed.templateSlug ?? null) : null;
    const templateId = parsed.mode === 'template' ? (parsed.templateId ?? null) : null;
    if (requestedFromDomain !== null) {
      const { rows } = await sql<{ res: RawSendContextResult | null }>`
        SELECT ludy_email.api_v1_resolve_send_context(
          ${auth.keySha256}::text,
          ${templateSlug}::text,
          ${templateId}::uuid,
          ${requestedFromDomain}::text
        ) AS res
      `.execute(db);
      return rows[0]?.res ?? null;
    }
    const { rows } = await sql<{ res: RawSendContextResult | null }>`
      SELECT ludy_email.api_v1_resolve_send_context(
        ${auth.keySha256}::text,
        ${templateSlug}::text,
        ${templateId}::uuid
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!ctxRow || ctxRow.status === 'unauthorized') return { status: 'unauthorized' };
  if (ctxRow.status === 'not_found') return { status: 'not_found' };
  if (ctxRow.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:send' };
  if (ctxRow.status === 'sender_domain_not_verified') {
    throw new DomainError(
      'SENDER_DOMAIN_NOT_VERIFIED',
      422,
      'The requested fromDomain is not a verified sender domain for this organization',
    );
  }
  if (ctxRow.status === 'template_not_found') {
    throw new DomainError('EMAIL_TEMPLATE_NOT_FOUND', 404, 'Transactional email template not found');
  }
  if (ctxRow.status === 'template_not_published') {
    throw new DomainError('EMAIL_TEMPLATE_NOT_PUBLISHED', 422, 'Transactional email template has no published version');
  }

  const requireVerifiedDomain = !isLocalUrl(cfg.publicUrl) || cfg.mailProvider !== 'smtp';
  const verifiedDomain = ctxRow.senderDomain ?? null;
  if (requireVerifiedDomain && !verifiedDomain) {
    throw new DomainError(
      'SENDER_DOMAIN_REQUIRED',
      422,
      'A verified organization sender domain is required before sending transactional email via API',
    );
  }

  const orgName = cleanHeaderText(ctxRow.orgName ?? 'Ludy', 120) || 'Ludy';
  const fromName = cleanHeaderText(parsed.fromName ?? orgName, 120) || orgName;
  const fallbackFrom = extractEmailAddress(cfg.smtpFrom) ?? 'noreply@ludy.local';
  const fromAddress = verifiedDomain ? `${fromLocalPart}@${verifiedDomain.domain}` : fallbackFrom;
  const messageIdDomain =
    verifiedDomain?.domain ?? extractEmailDomain(cfg.smtpFrom) ?? 'ludy.local';

  let subject: string;
  let preheader: string;
  let locale: EmailTemplateLocale;
  let blocks: EmailBlock[];
  let templateSlot: EmailTemplateSlot | null = null;

  if (parsed.mode === 'template') {
    const tpl = ctxRow.template;
    if (!tpl) {
      throw new DomainError('EMAIL_TEMPLATE_NOT_FOUND', 404, 'Transactional email template not found');
    }
    const tplBlocksParsed = zEmailBlocks.safeParse(tpl.blocks);
    if (!tplBlocksParsed.success) {
      throw new DomainError('EMAIL_TEMPLATE_INVALID', 422, 'Published template contains invalid blocks');
    }
    templateSlot = tpl.slot;
    locale = tpl.locale;
    subject = cleanHeaderText(substituteFields(tpl.subject, normalizedVars), 240);
    preheader = cleanHeaderText(substituteFields(tpl.preheader, normalizedVars), 240);
    blocks = substituteBlocks(tplBlocksParsed.data, normalizedVars);
  } else {
    locale = parsed.locale ?? 'vi';
    subject = cleanHeaderText(parsed.subject, 240);
    preheader = cleanHeaderText(parsed.preheader ?? '', 240);
    blocks = parsed.blocks ? parsed.blocks : splitInlineTextToBlocks(parsed.text!);
  }

  if (!subject) {
    throw new DomainError('VALIDATION', 422, 'Rendered email subject cannot be empty');
  }

  const validatedBlocks = zEmailBlocks.safeParse(blocks);
  if (!validatedBlocks.success) {
    const first = validatedBlocks.error.issues[0];
    throw new DomainError(
      'VALIDATION',
      422,
      first?.message ?? 'Rendered email blocks failed validation',
    );
  }
  blocks = validatedBlocks.data;

  const invalidUrlPath = findInvalidFinalBlockUrl(blocks);
  if (invalidUrlPath) {
    throw new DomainError(
      'UNSAFE_URL',
      422,
      `Block URL at ${invalidUrlPath} must be a concrete https:// or http:// URL (https:// only for images)`,
    );
  }

  const lintIssues = lintEmailContent({
    kind: 'transactional',
    slot: templateSlot,
    subject,
    preheader,
    blocks,
  });
  const blocking = lintIssues.filter(
    (issue) =>
      issue.code === 'UNSAFE_URL' ||
      issue.code === 'PROMOTIONAL_IN_TRANSACTIONAL' ||
      issue.code === 'MISSING_TEXT_PART',
  );
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new DomainError(first.code, 422, first.detail, { issues: blocking });
  }

  const canonicalRequest =
    parsed.mode === 'template'
      ? {
          mode: 'template',
          to: toAddress,
          ...(requestedFromDomain ? { fromDomain: requestedFromDomain } : {}),
          fromLocalPart,
          fromName: parsed.fromName ?? null,
          replyTo,
          templateSlug: parsed.templateSlug ?? null,
          templateId: parsed.templateId ?? null,
          variables: normalizedVars,
          ...(scheduledAt ? { sendAt: scheduledAt } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        }
      : {
          mode: 'inline',
          to: toAddress,
          ...(requestedFromDomain ? { fromDomain: requestedFromDomain } : {}),
          fromLocalPart,
          fromName: parsed.fromName ?? null,
          replyTo,
          subject: parsed.subject,
          preheader: parsed.preheader ?? '',
          locale,
          text: parsed.text ?? null,
          blocks: parsed.blocks ?? null,
          ...(scheduledAt ? { sendAt: scheduledAt } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        };
  const requestSha256 = sha256Hex(JSON.stringify(canonicalRequest));

  // Structured payload only (zero raw HTML in DB); worker renders HTML + text deterministically at send time.
  const mailPayload = {
    subject,
    preheader,
    locale,
    blocks,
    fromName,
    fromAddress,
    ...(replyTo ? { replyTo } : {}),
    ...(verifiedDomain ? { senderDomainId: verifiedDomain.id, dkimSelector: verifiedDomain.dkimSelector } : {}),
    orgName,
  };

  // Commercial monthly outbound email hard/soft ceiling (Issue #12738 Slice 1E, Section 4.4):
  // enforced atomically under ludy.email_quota:<orgId> inside ludy_kernel.enforce_billing_email_quota_trg on ludy_app;
  // Idempotency-Key replays return before INSERT so replayed requests are never refused.
  const sendEmailQuota = await resolveSoftHardQuota(billing.snapshot, auth.orgId, 'outboundEmailsPerMonth');
  const sendEmailHardCfg = sendEmailQuota && sendEmailQuota.hard !== null ? String(sendEmailQuota.hard) : '';
  const sendEmailSoftCfg = sendEmailQuota && sendEmailQuota.soft !== null ? String(sendEmailQuota.soft) : '';

  const sendRow = await runtime.orgless(async (db) => {
    try {
      if (sendEmailHardCfg !== '' || sendEmailSoftCfg !== '') {
        if (scheduledAt !== null || tags.length > 0) {
          const { rows } = await sql<{ res: RawSendResult | null }>`
            WITH _cfg AS MATERIALIZED (
              SELECT
                pg_catalog.set_config('ludy_billing.email_quota_hard', ${sendEmailHardCfg}, true) AS _h,
                pg_catalog.set_config('ludy_billing.email_quota_soft', ${sendEmailSoftCfg}, true) AS _s
            )
            SELECT ludy_email.api_v1_send(
              ${auth.keySha256}::text,
              ${idempotencyKey}::text,
              ${requestSha256}::text,
              ${toAddress}::text,
              ${subject}::text,
              ${messageIdDomain}::text,
              ${JSON.stringify(mailPayload)}::jsonb,
              ${EMAIL_API_V1_TEMPLATE}::text,
              ${scheduledAt}::timestamptz,
              ${JSON.stringify(tags)}::jsonb
            ) AS res
            FROM _cfg
          `.execute(db);
          return rows[0]?.res ?? null;
        }
        const { rows } = await sql<{ res: RawSendResult | null }>`
          WITH _cfg AS MATERIALIZED (
            SELECT
              pg_catalog.set_config('ludy_billing.email_quota_hard', ${sendEmailHardCfg}, true) AS _h,
              pg_catalog.set_config('ludy_billing.email_quota_soft', ${sendEmailSoftCfg}, true) AS _s
          )
          SELECT ludy_email.api_v1_send(
            ${auth.keySha256}::text,
            ${idempotencyKey}::text,
            ${requestSha256}::text,
            ${toAddress}::text,
            ${subject}::text,
            ${messageIdDomain}::text,
            ${JSON.stringify(mailPayload)}::jsonb,
            ${EMAIL_API_V1_TEMPLATE}::text
          ) AS res
          FROM _cfg
        `.execute(db);
        return rows[0]?.res ?? null;
      }
      if (scheduledAt !== null || tags.length > 0) {
        const { rows } = await sql<{ res: RawSendResult | null }>`
          SELECT ludy_email.api_v1_send(
            ${auth.keySha256}::text,
            ${idempotencyKey}::text,
            ${requestSha256}::text,
            ${toAddress}::text,
            ${subject}::text,
            ${messageIdDomain}::text,
            ${JSON.stringify(mailPayload)}::jsonb,
            ${EMAIL_API_V1_TEMPLATE}::text,
            ${scheduledAt}::timestamptz,
            ${JSON.stringify(tags)}::jsonb
          ) AS res
        `.execute(db);
        return rows[0]?.res ?? null;
      }
      const { rows } = await sql<{ res: RawSendResult | null }>`
        SELECT ludy_email.api_v1_send(
          ${auth.keySha256}::text,
          ${idempotencyKey}::text,
          ${requestSha256}::text,
          ${toAddress}::text,
          ${subject}::text,
          ${messageIdDomain}::text,
          ${JSON.stringify(mailPayload)}::jsonb,
          ${EMAIL_API_V1_TEMPLATE}::text
        ) AS res
      `.execute(db);
      return rows[0]?.res ?? null;
    } catch (err) {
      const mapped = mapBillingQuotaPgError(err);
      if (mapped) throw mapped;
      throw err;
    }
  });

  if (!sendRow || sendRow.status === 'unauthorized') return { status: 'unauthorized' };
  if (sendRow.status === 'not_found') return { status: 'not_found' };
  if (sendRow.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:send' };
  if (sendRow.status === 'idempotency_conflict') {
    throw new DomainError(
      'IDEMPOTENCY_CONFLICT',
      409,
      'Idempotency-Key was already used with a different request payload',
    );
  }
  if (sendRow.status === 'api_sending_paused_health_guard') {
    throw new DomainError(
      'API_SENDING_PAUSED_HEALTH_GUARD',
      422,
      'External API sending is paused by the 7-day deliverability health guard; an organization owner or admin must review and resume it in Ludy',
      {
        ...(sendRow.reason ? { reason: sendRow.reason } : {}),
        ...(sendRow.pausedAt ? { pausedAt: sendRow.pausedAt } : {}),
      },
    );
  }
  if (sendRow.status === 'daily_cap_exceeded') {
    return {
      status: 'rate_limited',
      retryAfterSeconds: 3600,
      code: 'DAILY_CAP_EXCEEDED',
      message: `Organization daily transactional API send cap (${sendRow.dailyCap ?? 1000}) reached`,
    };
  }
  if (sendRow.status === 'error') {
    throw new DomainError(
      sendRow.code ?? 'VALIDATION',
      toErrorStatus(sendRow.httpStatus),
      sendRow.message ?? 'Request rejected',
    );
  }
  if (sendRow.status !== 'ok' || !sendRow.response) {
    throw new DomainError('INTERNAL', 500, 'Unexpected email API send response');
  }

  return {
    status: 'ok',
    data: sendRow.response,
    replayed: sendRow.replayed === true,
  };
}

export async function runEmailApiV1MessageGet(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  messageId: string,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<{ message: EmailApiV1MessageDetail }>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  if (!UUID_RE.test(messageId)) return { status: 'not_found' };

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMessageGetResult | null }>`
      SELECT ludy_email.api_v1_message_get(
        ${auth.keySha256}::text,
        ${messageId}::uuid
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found' || row.status === 'message_not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:read' };
  if (row.status !== 'ok' || !row.message) return { status: 'not_found' };

  return {
    status: 'ok',
    data: { message: row.message },
  };
}

const zTrimmedEmail = z.string().trim().pipe(z.email().max(254));

const zContactUpsertPayload = z.strictObject({
  email: zTrimmedEmail,
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((v) => !RAW_HTML_ANGLE_RE.test(v) && !CONTROL_CHAR_RE.test(v), {
      message: 'name must not contain HTML angle brackets or control characters',
    })
    .optional(),
  partyKind: z.enum(['person', 'organization']).optional(),
  phone: z
    .string()
    .trim()
    .min(6)
    .max(40)
    .refine(
      (v) =>
        PHONE_CHARS_RE.test(v) &&
        !RAW_HTML_ANGLE_RE.test(v) &&
        !CONTROL_CHAR_RE.test(v) &&
        v.replace(/[^0-9]/g, '').length >= 6,
      { message: 'Invalid phone number' },
    )
    .optional(),
});

const zSubscriptionEvidence = z.strictObject({
  attestedOrigin: z.enum(CONSENT_ATTESTED_ORIGINS).optional(),
  legalConfirmed: z.boolean().optional(),
  consentedAt: z.iso.datetime({ offset: true }).optional(),
  metaHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'metaHash must be a 64-character lowercase hex SHA-256 digest')
    .optional(),
});

const zSubscriptionPayload = z
  .strictObject({
    contactPointId: zId.optional(),
    email: zTrimmedEmail.optional(),
    topicId: zId.optional(),
    action: z.enum(['opt_in', 'opt_out']),
    basis: z.enum(['api', 'double_opt_in']).optional(),
    consentTextVersion: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((v) => !RAW_HTML_ANGLE_RE.test(v) && !CONTROL_CHAR_RE.test(v), {
        message: 'consentTextVersion must not contain HTML or control characters',
      })
      .optional(),
    evidence: zSubscriptionEvidence.optional(),
  })
  .superRefine((v, ctx) => {
    const hasId = Boolean(v.contactPointId);
    const hasEmail = Boolean(v.email);
    if (hasId === hasEmail) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide exactly one of contactPointId or email',
      });
    }
    if (v.action === 'opt_in' && !v.basis) {
      ctx.addIssue({
        code: 'custom',
        path: ['basis'],
        message: 'opt_in requires basis ("api" or "double_opt_in")',
      });
    }
    if (v.action === 'opt_out' && v.basis === 'double_opt_in') {
      ctx.addIssue({
        code: 'custom',
        path: ['basis'],
        message: 'opt_out cannot use basis="double_opt_in"',
      });
    }
  });

const zAudienceMembersPayload = z.strictObject({
  contactPointIds: z.array(zId).min(1).max(100),
});

const zSequenceEnrollPayload = z
  .strictObject({
    contactPointId: zId.optional(),
    email: zTrimmedEmail.optional(),
  })
  .refine((v) => Boolean(v.contactPointId) !== Boolean(v.email), {
    message: 'Provide exactly one of contactPointId or email',
  });

function parseOptionalIdempotencyKey(header: string | undefined): string | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (trimmed.length < 1 || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new DomainError(
      'IDEMPOTENCY_KEY_INVALID',
      400,
      'Idempotency-Key header must be 1 to 128 printable characters when provided',
    );
  }
  return trimmed;
}

function handleSlice2MutationRow<T>(
  row: RawMutationResult<T> | null,
  requiredScope: OrgApiKeyScope,
  unexpectedMessage: string,
): EmailApiV1Outcome<T> {
  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope };
  if (row.status === 'idempotency_conflict') {
    throw new DomainError(
      'IDEMPOTENCY_CONFLICT',
      409,
      'Idempotency-Key was already used with a different request payload',
    );
  }
  if (row.status === 'error') {
    if (row.httpStatus === 429) {
      return {
        status: 'rate_limited',
        retryAfterSeconds: 3600,
        code: row.code ?? 'RATE_LIMITED',
        message: row.message ?? 'Too many requests, please retry later',
      };
    }
    throw new DomainError(
      row.code ?? 'VALIDATION',
      toErrorStatus(row.httpStatus),
      row.message ?? 'Request rejected',
    );
  }
  if (row.status !== 'ok' || !row.response) {
    throw new DomainError('INTERNAL', 500, unexpectedMessage);
  }
  return {
    status: 'ok',
    data: row.response,
    replayed: row.replayed === true,
  };
}

export async function runEmailApiV1ContactUpsert(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  idempotencyKeyHeader: string | undefined,
  rawBody: unknown,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1ContactUpsertResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:contacts', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const idempotencyKey = parseOptionalIdempotencyKey(idempotencyKeyHeader);
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object');
  }
  const parsed = zContactUpsertPayload.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid contact upsert payload');
  }

  const email = parsed.data.email.trim().toLowerCase();
  const name = parsed.data.name ?? null;
  const partyKind = parsed.data.partyKind ?? null;
  const phone = parsed.data.phone ?? null;
  const requestSha256 = sha256Hex(
    JSON.stringify({
      email,
      name,
      partyKind,
      phone,
    }),
  );

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMutationResult<EmailApiV1ContactUpsertResult> | null }>`
      SELECT ludy_email.api_v1_contact_upsert(
        ${auth.keySha256}::text,
        ${email}::text,
        ${name}::text,
        ${partyKind}::text,
        ${phone}::text,
        ${idempotencyKey}::text,
        ${requestSha256}::text
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  return handleSlice2MutationRow(row, 'email:contacts', 'Unexpected email API contact upsert response');
}

export async function runEmailApiV1SubscriptionRecord(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  idempotencyKeyHeader: string | undefined,
  rawBody: unknown,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1SubscriptionResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:contacts', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const idempotencyKey = parseOptionalIdempotencyKey(idempotencyKeyHeader);
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object');
  }
  const parsed = zSubscriptionPayload.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid subscription payload');
  }

  const { action } = parsed.data;
  const basis = action === 'opt_out' ? 'api' : parsed.data.basis!;
  if (action === 'opt_in' && basis === 'api') {
    if (!parsed.data.evidence?.attestedOrigin || parsed.data.evidence.legalConfirmed !== true) {
      throw new DomainError(
        'CONSENT_ATTESTATION_REQUIRED',
        422,
        'basis=api opt_in requires structured attestation evidence (attestedOrigin and legalConfirmed=true)',
      );
    }
  }

  const contactPointId = parsed.data.contactPointId ?? null;
  const email = parsed.data.email ? parsed.data.email.trim().toLowerCase() : null;
  const topicId = parsed.data.topicId ?? null;
  const consentTextVersion = parsed.data.consentTextVersion ?? null;
  const evidence = parsed.data.evidence ?? null;
  const requestSha256 = sha256Hex(
    JSON.stringify({
      contactPointId,
      email,
      topicId,
      action,
      basis,
      consentTextVersion,
      evidence: evidence
        ? {
            attestedOrigin: evidence.attestedOrigin ?? null,
            legalConfirmed: evidence.legalConfirmed ?? null,
            consentedAt: evidence.consentedAt ?? null,
            metaHash: evidence.metaHash ?? null,
          }
        : null,
    }),
  );

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMutationResult<EmailApiV1SubscriptionResult> | null }>`
      SELECT ludy_email.api_v1_subscription_record(
        ${auth.keySha256}::text,
        ${idempotencyKey}::text,
        ${requestSha256}::text,
        ${contactPointId}::uuid,
        ${email}::text,
        ${topicId}::uuid,
        ${action}::text,
        ${basis}::text,
        ${evidence ? JSON.stringify(evidence) : null}::jsonb,
        ${consentTextVersion}::text
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  return handleSlice2MutationRow(row, 'email:contacts', 'Unexpected email API subscription response');
}

export async function runEmailApiV1AudienceMembersMutate(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  audienceId: string,
  op: 'add' | 'remove',
  rawBody: unknown,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1AudienceMembersResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:contacts', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  if (!UUID_RE.test(audienceId)) return { status: 'not_found' };
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object');
  }
  const parsed = zAudienceMembersPayload.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid audience members payload');
  }

  const uniqueIds = [...new Set(parsed.data.contactPointIds)];

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMutationResult<EmailApiV1AudienceMembersResult> | null }>`
      SELECT ludy_email.api_v1_audience_members_mutate(
        ${auth.keySha256}::text,
        ${audienceId}::uuid,
        ${op}::text,
        ${uniqueIds}::uuid[]
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  return handleSlice2MutationRow(row, 'email:contacts', 'Unexpected email API audience members response');
}

export async function runEmailApiV1SequenceEnroll(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  idempotencyKeyHeader: string | undefined,
  sequenceId: string,
  rawBody: unknown,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1SequenceEnrollResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:contacts', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const idempotencyKey = parseOptionalIdempotencyKey(idempotencyKeyHeader);
  if (!UUID_RE.test(sequenceId)) return { status: 'not_found' };
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object');
  }
  const parsed = zSequenceEnrollPayload.safeParse(rawBody);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new DomainError('VALIDATION', 422, first?.message ?? 'Invalid sequence enroll payload');
  }

  const contactPointId = parsed.data.contactPointId ?? null;
  const email = parsed.data.email ? parsed.data.email.trim().toLowerCase() : null;
  const requestSha256 = sha256Hex(
    JSON.stringify({
      sequenceId,
      contactPointId,
      email,
    }),
  );

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMutationResult<EmailApiV1SequenceEnrollResult> | null }>`
      SELECT ludy_email.api_v1_sequence_enroll(
        ${auth.keySha256}::text,
        ${idempotencyKey}::text,
        ${requestSha256}::text,
        ${sequenceId}::uuid,
        ${contactPointId}::uuid,
        ${email}::text
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  return handleSlice2MutationRow(row, 'email:contacts', 'Unexpected email API sequence enroll response');
}

export interface EmailApiV1TemplateSummary {
  id: string;
  apiSlug: string;
  name: string;
  locale: EmailTemplateLocale;
  publishedVersion: number;
  subject: string;
  preheader: string;
  variables: string[];
  publishedAt: string;
  updatedAt: string;
}

export interface EmailApiV1TemplatesListResult {
  templates: EmailApiV1TemplateSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface EmailApiV1TemplateDetail extends EmailApiV1TemplateSummary {
  blocks: EmailBlock[];
  textBody: string;
  contentSha256: string;
}

export interface EmailApiV1DomainSummary {
  id: string;
  domain: string;
  status: 'pending' | 'verified' | 'failing';
  isDefault: boolean;
  dkimSelector: string;
  spfOk: boolean | null;
  dkimOk: boolean | null;
  dmarcPresent: boolean | null;
  dmarcPolicy: 'none' | 'quarantine' | 'reject' | null;
  marketingReady: boolean;
  verifiedAt: string | null;
  checkedAt: string | null;
}

export interface EmailApiV1DomainsListResult {
  domains: EmailApiV1DomainSummary[];
  verifiedCount: number;
  requireVerifiedDomain: boolean;
}

interface RawTemplatesListRow {
  id: string;
  apiSlug: string;
  name: string;
  locale: EmailTemplateLocale;
  publishedVersion: number;
  subject: string;
  preheader: string;
  blocks: unknown;
  publishedAt: string;
  updatedAt: string;
}

interface RawTemplatesListResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'ok';
  templates?: RawTemplatesListRow[];
  total?: number;
  limit?: number;
  offset?: number;
}

interface RawTemplateGetRow extends RawTemplatesListRow {
  textBody: string;
  contentSha256: string;
}

interface RawTemplateGetResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'template_not_found' | 'ok';
  template?: RawTemplateGetRow;
}

interface RawDomainRow {
  id: string;
  domain: string;
  status: 'pending' | 'verified' | 'failing';
  isDefault: boolean;
  dkimSelector: string;
  spfOk: boolean | null;
  spfCheckedInclude?: string | null;
  dkimOk: boolean | null;
  dmarcPresent: boolean | null;
  dmarcPolicy?: 'none' | 'quarantine' | 'reject' | null;
  verifiedAt: string | null;
  checkedAt: string | null;
}

interface RawDomainsListResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'ok';
  domains?: RawDomainRow[];
  verifiedCount?: number;
  byoProvider?: EmailByoProvider | null;
}

function parseBoundedIntQuery(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new DomainError('VALIDATION', 422, `${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new DomainError('VALIDATION', 422, `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export async function runEmailApiV1TemplatesList(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  query: {
    slug?: string | undefined;
    locale?: string | undefined;
    limit?: string | undefined;
    offset?: string | undefined;
  },
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1TemplatesListResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  let slug: string | null = null;
  if (query.slug !== undefined && query.slug.trim() !== '') {
    const parsedSlug = zEmailTemplateApiSlug.safeParse(query.slug.trim().toLowerCase());
    if (!parsedSlug.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid slug filter');
    }
    slug = parsedSlug.data;
  }

  let locale: EmailTemplateLocale | null = null;
  if (query.locale !== undefined && query.locale.trim() !== '') {
    const parsedLocale = zEmailTemplateLocale.safeParse(query.locale.trim().toLowerCase());
    if (!parsedLocale.success) {
      throw new DomainError('VALIDATION', 422, 'locale must be "vi" or "en"');
    }
    locale = parsedLocale.data;
  }

  const limit = parseBoundedIntQuery(query.limit, 'limit', 1, 50, 25);
  const offset = parseBoundedIntQuery(query.offset, 'offset', 0, 500, 0);

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawTemplatesListResult | null }>`
      SELECT ludy_email.api_v1_templates_list(
        ${auth.keySha256}::text,
        ${slug}::text,
        ${locale}::text,
        ${limit}::integer,
        ${offset}::integer
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:read' };
  if (row.status !== 'ok') return { status: 'not_found' };

  const templates: EmailApiV1TemplateSummary[] = (row.templates ?? []).map((item) => {
    const parsedBlocks = zEmailBlocks.safeParse(item.blocks);
    const variables = extractEmailTemplateVariables({
      subject: item.subject,
      preheader: item.preheader,
      blocks: parsedBlocks.success ? parsedBlocks.data : [],
    });
    return {
      id: item.id,
      apiSlug: item.apiSlug,
      name: item.name,
      locale: item.locale,
      publishedVersion: item.publishedVersion,
      subject: item.subject,
      preheader: item.preheader,
      variables,
      publishedAt: item.publishedAt,
      updatedAt: item.updatedAt,
    };
  });

  return {
    status: 'ok',
    data: {
      templates,
      total: Number(row.total ?? templates.length),
      limit: Number(row.limit ?? limit),
      offset: Number(row.offset ?? offset),
    },
  };
}

export async function runEmailApiV1TemplateGet(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  templateId: string,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<{ template: EmailApiV1TemplateDetail }>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  if (!UUID_RE.test(templateId)) return { status: 'not_found' };

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawTemplateGetResult | null }>`
      SELECT ludy_email.api_v1_template_get(
        ${auth.keySha256}::text,
        ${templateId}::uuid
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found' || row.status === 'template_not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:read' };
  if (row.status !== 'ok' || !row.template) return { status: 'not_found' };

  const t = row.template;
  const parsedBlocks = zEmailBlocks.safeParse(t.blocks);
  const blocks = parsedBlocks.success ? parsedBlocks.data : [];
  const variables = extractEmailTemplateVariables({
    subject: t.subject,
    preheader: t.preheader,
    blocks,
  });

  return {
    status: 'ok',
    data: {
      template: {
        id: t.id,
        apiSlug: t.apiSlug,
        name: t.name,
        locale: t.locale,
        publishedVersion: t.publishedVersion,
        subject: t.subject,
        preheader: t.preheader,
        blocks,
        textBody: t.textBody,
        variables,
        contentSha256: t.contentSha256,
        publishedAt: t.publishedAt,
        updatedAt: t.updatedAt,
      },
    },
  };
}

export async function runEmailApiV1DomainsList(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  cfg: EmailApiV1RuntimeConfig,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1DomainsListResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawDomainsListResult | null }>`
      SELECT ludy_email.api_v1_domains_list(
        ${auth.keySha256}::text
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:read' };
  if (row.status !== 'ok') return { status: 'not_found' };

  const requireVerifiedDomain = !isLocalUrl(cfg.publicUrl) || cfg.mailProvider !== 'smtp';
  const byoProvider = row.byoProvider ?? null;
  const spfInclude = effectiveSpfInclude(byoProvider);
  const domains: EmailApiV1DomainSummary[] = (row.domains ?? []).map((d) => {
    const spfOk = effectiveSpfOk({
      checkedAt: d.checkedAt ?? null,
      spfOk: d.spfOk ?? null,
      spfCheckedInclude: d.spfCheckedInclude ?? null,
      effectiveInclude: spfInclude,
      hasByoProvider: byoProvider !== null,
    });
    return {
      id: d.id,
      domain: d.domain,
      status: d.status,
      isDefault: d.isDefault === true,
      dkimSelector: d.dkimSelector,
      spfOk,
      dkimOk: d.dkimOk ?? null,
      dmarcPresent: d.dmarcPresent ?? null,
      dmarcPolicy: d.dmarcPolicy ?? null,
      marketingReady: marketingEligible(
        {
          status: d.status,
          spfOk,
          dkimOk: d.dkimOk ?? null,
          dmarcPresent: d.dmarcPresent ?? null,
        },
        spfInclude,
      ),
      verifiedAt: d.verifiedAt ?? null,
      checkedAt: d.checkedAt ?? null,
    };
  });

  return {
    status: 'ok',
    data: {
      domains,
      verifiedCount: Number(row.verifiedCount ?? 0),
      requireVerifiedDomain,
    },
  };
}

interface RawBatchTemplateRow {
  id: string;
  apiSlug: string | null;
  slot: EmailTemplateSlot | null;
  locale: EmailTemplateLocale;
  publishedVersion: number | null;
  version: number | null;
  subject: string | null;
  preheader: string | null;
  blocks: unknown;
}

interface RawBatchContextResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'ok';
  orgId?: string;
  orgName?: string;
  orgSlug?: string;
  keyId?: string;
  apiDailySendCap?: number;
  defaultSenderDomain?: {
    id: string;
    domain: string;
    dkimSelector: string;
  } | null;
  verifiedDomains?: Array<{
    id: string;
    domain: string;
    dkimSelector: string;
  }>;
  templates?: RawBatchTemplateRow[];
}

interface RawBatchSendResult {
  status:
    | 'unauthorized'
    | 'not_found'
    | 'forbidden'
    | 'idempotency_conflict'
    | 'api_sending_paused_health_guard'
    | 'daily_cap_exceeded'
    | 'error'
    | 'ok';
  code?: string;
  httpStatus?: number;
  message?: string;
  dailyCap?: number;
  reason?: string | null;
  pausedAt?: string | null;
  replayed?: boolean;
  response?: EmailApiV1SendBatchResult;
}

interface RawMessageCancelResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'message_not_found' | 'conflict' | 'ok';
  currentStatus?: string;
  message?: EmailApiV1MessageCancelResult;
}

interface RawSuppressionsListResult {
  status: 'unauthorized' | 'not_found' | 'forbidden' | 'error' | 'ok';
  code?: string;
  httpStatus?: number;
  message?: string;
  suppressions?: EmailApiV1SuppressionItem[];
  total?: number;
  limit?: number;
  offset?: number;
}

type PreparedBatchItem =
  | {
      index: number;
      valid: true;
      toAddress: string;
      subject: string;
      messageIdDomain: string;
      payload: Record<string, unknown>;
      templateKey: string;
      scheduledAt: string | null;
      tags: EmailApiTag[];
    }
  | {
      index: number;
      valid: false;
      errorCode: string;
      errorMessage: string;
    };

export async function runEmailApiV1SendBatch(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  idempotencyKeyHeader: string | undefined,
  rawBody: unknown,
  cfg: EmailApiV1RuntimeConfig,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1SendBatchResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:send', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  const idempotencyKey = (idempotencyKeyHeader ?? '').trim();
  if (idempotencyKey.length < 1 || idempotencyKey.length > 128 || CONTROL_CHAR_RE.test(idempotencyKey)) {
    throw new DomainError(
      'IDEMPOTENCY_KEY_REQUIRED',
      400,
      'Idempotency-Key header is required (1 to 128 printable characters)',
    );
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DomainError('VALIDATION', 422, 'Request body must be a JSON object with an "items" array');
  }
  const wrapper = rawBody as Record<string, unknown>;
  const extraKeys = Object.keys(wrapper).filter((k) => k !== 'items');
  if (extraKeys.length > 0 || !Array.isArray(wrapper.items)) {
    throw new DomainError('VALIDATION', 422, 'Request body must contain only an "items" array');
  }
  const rawItems = wrapper.items as unknown[];
  if (rawItems.length < 1 || rawItems.length > EMAIL_API_BATCH_MAX_ITEMS) {
    throw new DomainError(
      'BATCH_SIZE_INVALID',
      422,
      `Batch send accepts between 1 and ${EMAIL_API_BATCH_MAX_ITEMS} email items per request`,
    );
  }

  const parsedEntries: Array<
    | { ok: true; index: number; parsed: ParsedSendPayload; scheduledAt: string | null; tags: EmailApiTag[] }
    | { ok: false; index: number; errorCode: string; errorMessage: string }
  > = [];
  const templateSlugs = new Set<string>();
  const templateIds = new Set<string>();
  const requestedDomains = new Set<string>();

  for (let i = 0; i < rawItems.length; i += 1) {
    try {
      const parsed = parseSendPayload(rawItems[i]);
      const scheduledAt = parseSendAtFormat(parsed.sendAt);
      const tags = normalizeTags(parsed.tags);
      if (hasInvalidPostgresJsonText(parsed)) {
        throw new DomainError('VALIDATION', 422, 'Email item must not contain NUL bytes or lone UTF-16 surrogates');
      }
      if (parsed.fromDomain) requestedDomains.add(parsed.fromDomain);
      if (parsed.mode === 'template') {
        if (parsed.templateSlug) templateSlugs.add(parsed.templateSlug);
        if (parsed.templateId) templateIds.add(parsed.templateId.toLowerCase());
      }
      parsedEntries.push({ ok: true, index: i, parsed, scheduledAt, tags });
    } catch (error) {
      const code = error instanceof DomainError ? error.code : 'VALIDATION';
      const rawMessage = error instanceof DomainError ? error.message : 'Invalid email item';
      parsedEntries.push({
        ok: false,
        index: i,
        errorCode: code,
        errorMessage: sanitizePgJsonErrorMessage(rawMessage),
      });
    }
  }

  const ctxRow = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawBatchContextResult | null }>`
      SELECT ludy_email.api_v1_resolve_batch_context(
        ${auth.keySha256}::text,
        ${[...templateSlugs]}::text[],
        ${[...templateIds]}::uuid[],
        ${[...requestedDomains]}::text[]
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!ctxRow || ctxRow.status === 'unauthorized') return { status: 'unauthorized' };
  if (ctxRow.status === 'not_found') return { status: 'not_found' };
  if (ctxRow.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:send' };

  const requireVerifiedDomain = !isLocalUrl(cfg.publicUrl) || cfg.mailProvider !== 'smtp';
  const defaultDomain = ctxRow.defaultSenderDomain ?? null;
  const verifiedByDomain = new Map(
    (ctxRow.verifiedDomains ?? []).map((d) => [d.domain.toLowerCase(), d] as const),
  );
  if (defaultDomain) {
    verifiedByDomain.set(defaultDomain.domain.toLowerCase(), defaultDomain);
  }
  const templatesById = new Map<string, RawBatchTemplateRow>();
  const templatesBySlug = new Map<string, RawBatchTemplateRow>();
  for (const tpl of ctxRow.templates ?? []) {
    templatesById.set(tpl.id.toLowerCase(), tpl);
    if (tpl.apiSlug) templatesBySlug.set(tpl.apiSlug.toLowerCase(), tpl);
  }

  const orgName = cleanHeaderText(ctxRow.orgName ?? 'Ludy', 120) || 'Ludy';
  const fallbackFrom = extractEmailAddress(cfg.smtpFrom) ?? 'noreply@ludy.local';
  const fallbackDomain = extractEmailDomain(cfg.smtpFrom) ?? 'ludy.local';

  const preparedItems: PreparedBatchItem[] = [];
  const canonicalForHash: unknown[] = [];

  for (const entry of parsedEntries) {
    if (!entry.ok) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: entry.errorCode,
        errorMessage: entry.errorMessage,
      });
      canonicalForHash.push({ index: entry.index, invalid: true, raw: rawItems[entry.index] ?? null });
      continue;
    }

    const { parsed, scheduledAt, tags } = entry;
    const toAddress = parsed.to.trim().toLowerCase();
    const replyTo = parsed.replyTo ? parsed.replyTo.trim().toLowerCase() : null;
    const fromLocalPart = parsed.fromLocalPart ?? 'noreply';
    const requestedFromDomain = parsed.fromDomain ?? null;
    const normalizedVars = parsed.mode === 'template' ? normalizeVariables(parsed.variables) : {};

    canonicalForHash.push(
      parsed.mode === 'template'
        ? {
            mode: 'template',
            to: toAddress,
            ...(requestedFromDomain ? { fromDomain: requestedFromDomain } : {}),
            fromLocalPart,
            fromName: parsed.fromName ?? null,
            replyTo,
            templateSlug: parsed.templateSlug ?? null,
            templateId: parsed.templateId ?? null,
            variables: normalizedVars,
            ...(scheduledAt ? { sendAt: scheduledAt } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          }
        : {
            mode: 'inline',
            to: toAddress,
            ...(requestedFromDomain ? { fromDomain: requestedFromDomain } : {}),
            fromLocalPart,
            fromName: parsed.fromName ?? null,
            replyTo,
            subject: parsed.subject,
            preheader: parsed.preheader ?? '',
            locale: parsed.locale ?? 'vi',
            text: parsed.text ?? null,
            blocks: parsed.blocks ?? null,
            ...(scheduledAt ? { sendAt: scheduledAt } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          },
    );

    const verifiedDomain = requestedFromDomain
      ? (verifiedByDomain.get(requestedFromDomain) ?? null)
      : defaultDomain;

    if (requestedFromDomain && !verifiedDomain) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'SENDER_DOMAIN_NOT_VERIFIED',
        errorMessage: 'The requested fromDomain is not a verified sender domain for this organization',
      });
      continue;
    }
    if (requireVerifiedDomain && !verifiedDomain) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'SENDER_DOMAIN_REQUIRED',
        errorMessage: 'A verified organization sender domain is required before sending transactional email via API',
      });
      continue;
    }

    const fromName = cleanHeaderText(parsed.fromName ?? orgName, 120) || orgName;
    const fromAddress = verifiedDomain ? `${fromLocalPart}@${verifiedDomain.domain}` : fallbackFrom;
    const messageIdDomain = verifiedDomain?.domain ?? fallbackDomain;

    let subject: string;
    let preheader: string;
    let locale: EmailTemplateLocale;
    let blocks: EmailBlock[];
    let templateSlot: EmailTemplateSlot | null = null;

    if (parsed.mode === 'template') {
      const tpl = parsed.templateId
        ? templatesById.get(parsed.templateId.toLowerCase())
        : parsed.templateSlug
          ? templatesBySlug.get(parsed.templateSlug.toLowerCase())
          : undefined;
      if (!tpl) {
        preparedItems.push({
          index: entry.index,
          valid: false,
          errorCode: 'EMAIL_TEMPLATE_NOT_FOUND',
          errorMessage: 'Transactional email template not found',
        });
        continue;
      }
      if (tpl.publishedVersion === null || tpl.version === null || tpl.subject === null) {
        preparedItems.push({
          index: entry.index,
          valid: false,
          errorCode: 'EMAIL_TEMPLATE_NOT_PUBLISHED',
          errorMessage: 'Transactional email template has no published version',
        });
        continue;
      }
      const tplBlocksParsed = zEmailBlocks.safeParse(tpl.blocks);
      if (!tplBlocksParsed.success) {
        preparedItems.push({
          index: entry.index,
          valid: false,
          errorCode: 'EMAIL_TEMPLATE_INVALID',
          errorMessage: 'Published template contains invalid blocks',
        });
        continue;
      }
      templateSlot = tpl.slot;
      locale = tpl.locale;
      subject = cleanHeaderText(substituteFields(tpl.subject, normalizedVars), 240);
      preheader = cleanHeaderText(substituteFields(tpl.preheader ?? '', normalizedVars), 240);
      blocks = substituteBlocks(tplBlocksParsed.data, normalizedVars);
    } else {
      locale = parsed.locale ?? 'vi';
      subject = cleanHeaderText(parsed.subject, 240);
      preheader = cleanHeaderText(parsed.preheader ?? '', 240);
      blocks = parsed.blocks ? parsed.blocks : splitInlineTextToBlocks(parsed.text!);
    }

    if (!subject) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'VALIDATION',
        errorMessage: 'Rendered email subject cannot be empty',
      });
      continue;
    }

    const validatedBlocks = zEmailBlocks.safeParse(blocks);
    if (!validatedBlocks.success) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'VALIDATION',
        errorMessage: sanitizePgJsonErrorMessage(
          validatedBlocks.error.issues[0]?.message ?? 'Rendered email blocks failed validation',
        ),
      });
      continue;
    }
    blocks = validatedBlocks.data;

    const invalidUrlPath = findInvalidFinalBlockUrl(blocks);
    if (invalidUrlPath) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'UNSAFE_URL',
        errorMessage: `Block URL at ${invalidUrlPath} must be a concrete https:// or http:// URL (https:// only for images)`,
      });
      continue;
    }

    const lintIssues = lintEmailContent({
      kind: 'transactional',
      slot: templateSlot,
      subject,
      preheader,
      blocks,
    });
    const blocking = lintIssues.filter(
      (issue) =>
        issue.code === 'UNSAFE_URL' ||
        issue.code === 'PROMOTIONAL_IN_TRANSACTIONAL' ||
        issue.code === 'MISSING_TEXT_PART',
    );
    if (blocking.length > 0) {
      const first = blocking[0]!;
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: first.code,
        errorMessage: sanitizePgJsonErrorMessage(first.detail),
      });
      continue;
    }

    const mailPayload: Record<string, unknown> = {
      subject,
      preheader,
      locale,
      blocks,
      fromName,
      fromAddress,
      ...(replyTo ? { replyTo } : {}),
      ...(verifiedDomain ? { senderDomainId: verifiedDomain.id, dkimSelector: verifiedDomain.dkimSelector } : {}),
      orgName,
    };

    // Isolate NUL bytes and lone UTF-16 surrogates per item so one bad item never breaks PostgreSQL ::jsonb parsing for the entire batch.
    if (hasInvalidPostgresJsonText(toAddress) || hasInvalidPostgresJsonText(subject) || hasInvalidPostgresJsonText(mailPayload)) {
      preparedItems.push({
        index: entry.index,
        valid: false,
        errorCode: 'VALIDATION',
        errorMessage: 'Email content must not contain NUL bytes or lone UTF-16 surrogates',
      });
      continue;
    }

    preparedItems.push({
      index: entry.index,
      valid: true,
      toAddress,
      subject,
      messageIdDomain,
      payload: mailPayload,
      templateKey: EMAIL_API_V1_TEMPLATE,
      scheduledAt,
      tags,
    });
  }

  const requestSha256 = sha256Hex(JSON.stringify({ items: canonicalForHash }));

  // Commercial monthly outbound email hard/soft ceiling (Issue #12738 Slice 1E, Section 4.4):
  // enforced atomically under ludy.email_quota:<orgId> inside ludy_kernel.enforce_billing_email_quota_trg on ludy_app;
  // Idempotency-Key replays return before INSERT so replayed batches are never refused.
  const validBatchCount = preparedItems.filter((item) => item.valid).length;
  const batchEmailQuota =
    validBatchCount > 0
      ? await resolveSoftHardQuota(billing.snapshot, auth.orgId, 'outboundEmailsPerMonth')
      : null;
  const batchEmailHardCfg = batchEmailQuota && batchEmailQuota.hard !== null ? String(batchEmailQuota.hard) : '';
  const batchEmailSoftCfg = batchEmailQuota && batchEmailQuota.soft !== null ? String(batchEmailQuota.soft) : '';

  const sendRow = await runtime.orgless(async (db) => {
    try {
      if (batchEmailHardCfg !== '' || batchEmailSoftCfg !== '') {
        const { rows } = await sql<{ res: RawBatchSendResult | null }>`
          WITH _cfg AS MATERIALIZED (
            SELECT
              pg_catalog.set_config('ludy_billing.email_quota_hard', ${batchEmailHardCfg}, true) AS _h,
              pg_catalog.set_config('ludy_billing.email_quota_soft', ${batchEmailSoftCfg}, true) AS _s
          )
          SELECT ludy_email.api_v1_send_batch(
            ${auth.keySha256}::text,
            ${idempotencyKey}::text,
            ${requestSha256}::text,
            ${JSON.stringify(preparedItems)}::jsonb
          ) AS res
          FROM _cfg
        `.execute(db);
        return rows[0]?.res ?? null;
      }
      const { rows } = await sql<{ res: RawBatchSendResult | null }>`
        SELECT ludy_email.api_v1_send_batch(
          ${auth.keySha256}::text,
          ${idempotencyKey}::text,
          ${requestSha256}::text,
          ${JSON.stringify(preparedItems)}::jsonb
        ) AS res
      `.execute(db);
      return rows[0]?.res ?? null;
    } catch (err) {
      const mapped = mapBillingQuotaPgError(err);
      if (mapped) throw mapped;
      throw err;
    }
  });

  if (!sendRow || sendRow.status === 'unauthorized') return { status: 'unauthorized' };
  if (sendRow.status === 'not_found') return { status: 'not_found' };
  if (sendRow.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:send' };
  if (sendRow.status === 'idempotency_conflict') {
    throw new DomainError(
      'IDEMPOTENCY_CONFLICT',
      409,
      'Idempotency-Key was already used with a different request payload',
    );
  }
  if (sendRow.status === 'api_sending_paused_health_guard') {
    throw new DomainError(
      'API_SENDING_PAUSED_HEALTH_GUARD',
      422,
      'External API sending is paused by the 7-day deliverability health guard; an organization owner or admin must review and resume it in Ludy',
      {
        ...(sendRow.reason ? { reason: sendRow.reason } : {}),
        ...(sendRow.pausedAt ? { pausedAt: sendRow.pausedAt } : {}),
      },
    );
  }
  if (sendRow.status === 'daily_cap_exceeded') {
    return {
      status: 'rate_limited',
      retryAfterSeconds: 3600,
      code: 'DAILY_CAP_EXCEEDED',
      message: `Organization daily transactional API send cap (${sendRow.dailyCap ?? 1000}) reached`,
    };
  }
  if (sendRow.status === 'error') {
    throw new DomainError(
      sendRow.code ?? 'VALIDATION',
      toErrorStatus(sendRow.httpStatus),
      sendRow.message ?? 'Batch send request rejected',
    );
  }
  if (sendRow.status !== 'ok' || !sendRow.response) {
    throw new DomainError('INTERNAL', 500, 'Unexpected email API batch send response');
  }

  return {
    status: 'ok',
    data: sendRow.response,
    replayed: sendRow.replayed === true,
  };
}

export async function runEmailApiV1MessageCancel(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  messageId: string,
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<{ message: EmailApiV1MessageCancelResult }>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:send', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  if (!UUID_RE.test(messageId)) return { status: 'not_found' };

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawMessageCancelResult | null }>`
      SELECT ludy_email.api_v1_message_cancel(
        ${auth.keySha256}::text,
        ${messageId}::uuid
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found' || row.status === 'message_not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:send' };
  if (row.status === 'conflict') {
    throw new DomainError(
      'MESSAGE_NOT_CANCELLABLE',
      409,
      `Message cannot be cancelled from status "${row.currentStatus ?? 'unknown'}"; only scheduled messages can be cancelled`,
      row.currentStatus ? { currentStatus: row.currentStatus } : undefined,
    );
  }
  if (row.status !== 'ok' || !row.message) {
    throw new DomainError('INTERNAL', 500, 'Unexpected email API cancel response');
  }

  return {
    status: 'ok',
    data: { message: row.message },
  };
}

export async function runEmailApiV1SuppressionsList(
  runtime: Runtime,
  billing: SignBilling,
  authHeader: string | undefined,
  query: {
    scope?: string | undefined;
    reason?: string | undefined;
    limit?: string | undefined;
    offset?: string | undefined;
  },
  limitKey?: SignTokenLimiterFn,
  peekLimitKey?: SignTokenLimiterFn,
): Promise<EmailApiV1Outcome<EmailApiV1SuppressionsListResult>> {
  const auth = await authenticateEmailApiKey(runtime, billing, authHeader, 'email:read', limitKey, peekLimitKey);
  if (auth.status !== 'ok') return auth;

  let scope: EmailApiSuppressionScope | null = null;
  if (query.scope !== undefined && query.scope.trim() !== '') {
    const normalized = query.scope.trim().toLowerCase();
    if (!(SUPPRESSION_SCOPES as readonly string[]).includes(normalized)) {
      throw new DomainError('VALIDATION', 422, 'scope must be "all" or "marketing"');
    }
    scope = normalized as EmailApiSuppressionScope;
  }

  let reason: EmailApiSuppressionReason | null = null;
  if (query.reason !== undefined && query.reason.trim() !== '') {
    const normalized = query.reason.trim().toLowerCase();
    if (!(SUPPRESSION_REASONS as readonly string[]).includes(normalized)) {
      throw new DomainError(
        'VALIDATION',
        422,
        `reason must be one of: ${SUPPRESSION_REASONS.join(', ')}`,
      );
    }
    reason = normalized as EmailApiSuppressionReason;
  }

  const limit = parseBoundedIntQuery(query.limit, 'limit', 1, 100, 25);
  const offset = parseBoundedIntQuery(query.offset, 'offset', 0, 5000, 0);

  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ res: RawSuppressionsListResult | null }>`
      SELECT ludy_email.api_v1_suppressions_list(
        ${auth.keySha256}::text,
        ${scope}::text,
        ${reason}::text,
        ${limit}::integer,
        ${offset}::integer
      ) AS res
    `.execute(db);
    return rows[0]?.res ?? null;
  });

  if (!row || row.status === 'unauthorized') return { status: 'unauthorized' };
  if (row.status === 'not_found') return { status: 'not_found' };
  if (row.status === 'forbidden') return { status: 'forbidden', requiredScope: 'email:read' };
  if (row.status === 'error') {
    throw new DomainError(
      row.code ?? 'VALIDATION',
      toErrorStatus(row.httpStatus),
      row.message ?? 'Invalid suppression query',
    );
  }
  if (row.status !== 'ok') return { status: 'not_found' };

  return {
    status: 'ok',
    data: {
      suppressions: row.suppressions ?? [],
      total: Number(row.total ?? 0),
      limit: Number(row.limit ?? limit),
      offset: Number(row.offset ?? offset),
    },
  };
}
