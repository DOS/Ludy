// SPDX-License-Identifier: AGPL-3.0-only
// Postmark HTTP mail provider and constant-time authenticated webhook handler (#11939, Wave C5a).
// Sends strictly to https://api.postmarkapp.com/email (no user-supplied base URL, redirect: 'manual', bounded timeout).
// Postmark SendEmail has no idempotency key, so sendRetrySafety is 'never'.
// Never logs or returns X-Postmark-Server-Token, webhook secrets, recipient addresses, or raw provider error messages.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { buildOutboundHeaders, isSafeSenderAddress } from './headers.ts';
import {
  type EmailProviderHealthCheckResult,
  type MailErrorKind,
  type MailEvent,
  type MailEventKind,
  type MailProvider,
  type OutboundMail,
  type SendResult,
  WebhookRejected,
  type WebhookRequest,
} from './types.ts';

const POSTMARK_API_URL = 'https://api.postmarkapp.com/email';
const POSTMARK_SERVER_API_URL = 'https://api.postmarkapp.com/server';
const POSTMARK_ALLOWED_HOSTS: ReadonlySet<string> = new Set(['api.postmarkapp.com']);
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const MAX_ID = 255;
const MAX_AUTH_HEADER_LENGTH = 4096;
const MAX_TAG_LENGTH = 255;
const MAX_METADATA_ENTRIES = 10;
const MAX_METADATA_KEY_LENGTH = 20;
const MAX_METADATA_VALUE_LENGTH = 80;
const MAX_ERROR_BODY_BYTES = 16 * 1024;

export const DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER = 'x-postmark-webhook-secret';
export const POSTMARK_MESSAGE_STREAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const POSTMARK_WEBHOOK_HEADER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const RESERVED_WEBHOOK_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'transfer-encoding',
]);

// Per-process random key for constant-time string comparison via HMAC-SHA256 (eliminates length-timing oracle).
const COMPARE_KEY = randomBytes(32);

const POSTMARK_BOUNCE_TYPES: ReadonlySet<string> = new Set([
  'HardBounce',
  'Transient',
  'Unsubscribe',
  'Subscribe',
  'AutoResponder',
  'AddressChange',
  'DnsError',
  'SpamNotification',
  'OpenRelayTest',
  'Unknown',
  'SoftBounce',
  'VirusNotification',
  'ChallengeVerification',
  'BadEmailAddress',
  'SpamComplaint',
  'ManuallyDeactivated',
  'Unconfirmed',
  'Blocked',
  'SMTPApiError',
  'InboundError',
  'DMARCPolicy',
  'TemplateRenderingFailed',
]);

const POSTMARK_SUBSCRIPTION_ORIGINS: ReadonlySet<string> = new Set(['Recipient', 'Customer', 'Admin']);

// Informational Postmark Bounce types that are not delivery failures (must never trigger 30-day soft-bounce pause).
const POSTMARK_NON_FAILURE_BOUNCE_TYPES: ReadonlySet<string> = new Set([
  'AutoResponder',
  'Subscribe',
  'AddressChange',
  'ChallengeVerification',
]);
const POSTMARK_NON_FAILURE_BOUNCE_TYPE_CODES: ReadonlySet<number> = new Set([32, 64, 128, 16384]);

export interface PostmarkWebhookOptions {
  // Shared secret checked in constant time against webhookSecretHeader (default: x-postmark-webhook-secret).
  webhookSecret?: string | undefined;
  webhookSecretHeader?: string | undefined;
  // HTTP Basic Auth credentials checked in constant time against Authorization: Basic <base64>.
  // When both webhookSecret and webhookUsername/webhookPassword are set, BOTH must match.
  webhookUsername?: string | undefined;
  webhookPassword?: string | undefined;
}

export interface PostmarkOptions extends PostmarkWebhookOptions {
  serverToken: string;
  from: string;
  senderName?: string | undefined;
  messageStream?: string | undefined;
  broadcastMessageStream?: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPrintableHeaderToken(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

function normalizeWebhookHeaderName(raw: string | undefined): string {
  const name = (raw ?? DEFAULT_POSTMARK_WEBHOOK_SECRET_HEADER).trim().toLowerCase();
  if (!POSTMARK_WEBHOOK_HEADER_PATTERN.test(name) || RESERVED_WEBHOOK_HEADERS.has(name)) {
    throw new Error('invalid Postmark webhook secret header name');
  }
  return name;
}

function validateWebhookOptions(options: PostmarkWebhookOptions): {
  hasAuth: boolean;
  secretHeader: string;
  secret?: string;
  basicUser?: string;
  basicPass?: string;
} {
  const secretHeader = normalizeWebhookHeaderName(options.webhookSecretHeader);
  const secret = options.webhookSecret !== undefined && options.webhookSecret.length > 0 ? options.webhookSecret : undefined;
  const basicUser = options.webhookUsername !== undefined && options.webhookUsername.length > 0 ? options.webhookUsername : undefined;
  const basicPass = options.webhookPassword !== undefined && options.webhookPassword.length > 0 ? options.webhookPassword : undefined;

  if (secret !== undefined && hasControlChar(secret)) {
    throw new Error('invalid Postmark webhook secret');
  }
  if (Boolean(basicUser) !== Boolean(basicPass)) {
    throw new Error('Postmark webhook Basic Auth requires both username and password');
  }
  if (basicUser !== undefined && (hasControlChar(basicUser) || basicUser.includes(':'))) {
    throw new Error('invalid Postmark webhook Basic Auth username');
  }
  if (basicPass !== undefined && hasControlChar(basicPass)) {
    throw new Error('invalid Postmark webhook Basic Auth password');
  }

  return {
    hasAuth: secret !== undefined || (basicUser !== undefined && basicPass !== undefined),
    secretHeader,
    ...(secret !== undefined ? { secret } : {}),
    ...(basicUser !== undefined && basicPass !== undefined ? { basicUser, basicPass } : {}),
  };
}

function constantTimeEqual(given: string, expected: string): boolean {
  const givenDigest = createHmac('sha256', COMPARE_KEY).update(given, 'utf8').digest();
  const expectedDigest = createHmac('sha256', COMPARE_KEY).update(expected, 'utf8').digest();
  return timingSafeEqual(givenDigest, expectedDigest);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function cleanHeader(value: string): string {
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function stripControl(value: string): string {
  // oxlint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
}

function formatFrom(from: string, name: string): string {
  const address = stripControl(/<([^<>\s]+)>/.exec(from)?.[1] ?? from.trim());
  // oxlint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f"<>\\,;]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return clean ? `${clean} <${address}>` : cleanHeader(from);
}

function buildMetadata(raw: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(raw)) {
    if (count >= MAX_METADATA_ENTRIES) break;
    const key = stripControl(rawKey).slice(0, MAX_METADATA_KEY_LENGTH);
    if (!key || key === 'prototype' || key in Object.prototype || Object.hasOwn(out, key)) continue;
    const val = cleanHeader(String(rawValue)).slice(0, MAX_METADATA_VALUE_LENGTH);
    out[key] = val;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

function buildPostmarkPayload(
  mail: OutboundMail,
  options: Pick<PostmarkOptions, 'from' | 'senderName' | 'messageStream' | 'broadcastMessageStream'>,
): Record<string, unknown> {
  const baseFrom = mail.fromAddress && isSafeSenderAddress(mail.fromAddress) ? mail.fromAddress : options.from;
  const from = mail.fromName
    ? formatFrom(baseFrom, mail.fromName)
    : options.senderName && !baseFrom.includes('<')
      ? formatFrom(baseFrom, options.senderName)
      : cleanHeader(baseFrom);

  const outboundHeaders = buildOutboundHeaders(mail);
  const headersList: Array<{ Name: string; Value: string }> = [];
  if (mail.messageId) {
    const cleaned = stripControl(mail.messageId);
    if (cleaned.length > 0) {
      headersList.push({ Name: 'Message-ID', Value: cleaned });
      // Postmark rewrites custom Message-ID headers to <id>@mtasv.net unless X-PM-KeepID is set,
      // which would break Ludy reply threading and campaign/follow-up attribution.
      headersList.push({ Name: 'X-PM-KeepID', Value: 'true' });
    }
  }
  if (mail.inReplyTo) {
    const cleaned = stripControl(mail.inReplyTo);
    if (cleaned.length > 0) headersList.push({ Name: 'In-Reply-To', Value: cleaned });
  }
  if (mail.references?.length) {
    const cleaned = mail.references.map(stripControl).filter((ref) => ref.length > 0);
    if (cleaned.length > 0) headersList.push({ Name: 'References', Value: cleaned.join(' ') });
  }
  for (const [name, value] of Object.entries(outboundHeaders)) {
    headersList.push({ Name: name, Value: value });
  }

  const tag = mail.tag ? cleanHeader(mail.tag).slice(0, MAX_TAG_LENGTH) : undefined;
  const metadata = buildMetadata(mail.metadata);
  const resolvedStream = mail.stream === 'marketing' ? (options.broadcastMessageStream ?? options.messageStream) : options.messageStream;

  return {
    From: from,
    To: cleanHeader(mail.to),
    Subject: cleanHeader(mail.subject),
    TextBody: mail.text,
    HtmlBody: mail.html,
    // Keep provider-side open/link tracking explicitly off so Postmark server defaults never override Ludy's tracking-off-by-default rule (email plan §3.8).
    TrackOpens: false,
    TrackLinks: 'None',
    ...(mail.replyTo ? { ReplyTo: cleanHeader(mail.replyTo) } : {}),
    ...(resolvedStream ? { MessageStream: resolvedStream } : {}),
    ...(tag ? { Tag: tag } : {}),
    ...(metadata ? { Metadata: metadata } : {}),
    ...(headersList.length > 0 ? { Headers: headersList } : {}),
    ...(mail.attachments?.length
      ? {
          Attachments: mail.attachments.map((attachment) => ({
            Name: cleanHeader(attachment.filename),
            Content: (typeof attachment.content === 'string'
              ? Buffer.from(attachment.content, 'utf8')
              : Buffer.from(attachment.content)
            ).toString('base64'),
            ContentType: cleanHeader(attachment.contentType),
          })),
        }
      : {}),
  };
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<Record<string, unknown> | null> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelResponseBody(response);
      return null;
    }
  }
  let text: string;
  try {
    if (!response.body) {
      text = await response.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    } else {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          total += step.value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return null;
          }
          chunks.push(step.value);
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(chunks, total).toString('utf8');
    }
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
}

function classifyPostmark422(errorCode: number | undefined, message: string): MailErrorKind {
  // Postmark API ErrorCode mapping (https://postmarkapp.com/developer/api/overview#error-codes):
  // 10 = Bad or missing API token, 405 = Not allowed to send, 406 = Inactive recipient (hard bounced/complaint/suppressed),
  // 100 = Maintenance, 300 = Invalid email request, 429 = Rate limit exceeded.
  if (errorCode === 10 || errorCode === 405) return 'auth';
  if (errorCode === 406) return 'suppressed_by_provider';
  if (errorCode === 100) return 'transient';
  if (errorCode === 429) return 'rate_limited';
  if (errorCode === 300) {
    // Only mark invalid_recipient when Postmark explicitly attributes the syntax error to the To/recipient field.
    // Never copy the raw message into SendResult.code or logs.
    if (/\b(?:invalid|malformed)\s+(?:['"]?to['"]?|recipient)\s+address\b|\binvalid\s+['"]?to['"]?\s+field\b/i.test(message)) {
      return 'invalid_recipient';
    }
  }
  return 'bad_request';
}

async function classifyPostmarkResponse(response: Response, suppressionScope?: 'all' | 'marketing'): Promise<SendResult> {
  if (response.ok) {
    const body = await readBoundedJson(response, MAX_ERROR_BODY_BYTES);
    const rawId = typeof body?.MessageID === 'string' ? body.MessageID : undefined;
    const id = rawId && rawId.length > 0 && rawId.length <= MAX_ID && !hasControlChar(rawId) ? rawId : undefined;
    return id ? { status: 'accepted', providerMessageId: id } : { status: 'accepted' };
  }
  if (response.status >= 300 && response.status < 400) {
    await cancelResponseBody(response);
    return { status: 'rejected', error: 'bad_request', code: 'POSTMARK_REDIRECT' };
  }
  if (response.status >= 500) {
    if (response.status === 503) {
      const body = await readBoundedJson(response, MAX_ERROR_BODY_BYTES);
      if (body?.ErrorCode === 100) {
        // Postmark ErrorCode 100 on HTTP 503 means API maintenance refused the request before accepting mail.
        return { status: 'rejected', error: 'transient', code: 'POSTMARK_503_100' };
      }
      return { status: 'unknown', code: 'POSTMARK_503' };
    }
    await cancelResponseBody(response);
    return { status: 'unknown', code: `POSTMARK_${response.status}` };
  }
  if (response.status === 429) {
    const wait = retryAfterMs(response);
    await cancelResponseBody(response);
    return { status: 'rejected', error: 'rate_limited', code: 'POSTMARK_429', ...(wait ? { retryAfterMs: wait } : {}) };
  }
  if (response.status === 401 || response.status === 403) {
    await cancelResponseBody(response);
    return { status: 'rejected', error: 'auth', code: `POSTMARK_${response.status}` };
  }
  if (response.status === 422) {
    const body = await readBoundedJson(response, MAX_ERROR_BODY_BYTES);
    const rawCode = body?.ErrorCode;
    const errorCode =
      typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode > 0 && rawCode <= 999_999 ? rawCode : undefined;
    const message = typeof body?.Message === 'string' ? body.Message : '';
    const code = errorCode !== undefined ? `POSTMARK_422_${errorCode}` : 'POSTMARK_422';
    const error = classifyPostmark422(errorCode, message);
    return {
      status: 'rejected',
      error,
      code,
      ...(error === 'suppressed_by_provider' && suppressionScope === 'marketing' ? { suppressionScope: 'marketing' as const } : {}),
    };
  }
  await cancelResponseBody(response);
  return { status: 'rejected', error: 'bad_request', code: `POSTMARK_${response.status}` };
}

function getHeaderCaseInsensitive(request: WebhookRequest, lowerName: string): string | undefined {
  if (Object.hasOwn(request.headers, lowerName)) return request.headers[lowerName];
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

function verifyBasicAuth(headerValue: string | undefined, expectedUser: string, expectedPass: string): void {
  if (!headerValue || headerValue.length > MAX_AUTH_HEADER_LENGTH) {
    throw new WebhookRejected('signature');
  }
  const match = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(headerValue.trim());
  if (!match) {
    throw new WebhookRejected('signature');
  }
  const encoded = match[1] as string;
  if (encoded.length % 4 !== 0) {
    throw new WebhookRejected('signature');
  }
  const decodedBytes = Buffer.from(encoded, 'base64');
  if (decodedBytes.toString('base64') !== encoded) {
    throw new WebhookRejected('signature');
  }
  const decoded = decodedBytes.toString('utf8');
  const colonIndex = decoded.indexOf(':');
  if (colonIndex <= 0) {
    throw new WebhookRejected('signature');
  }
  const givenUser = decoded.slice(0, colonIndex);
  const givenPass = decoded.slice(colonIndex + 1);
  // Evaluate both HMAC comparisons before branching to avoid short-circuit timing leaks.
  const userOk = constantTimeEqual(givenUser, expectedUser);
  const passOk = constantTimeEqual(givenPass, expectedPass);
  if (!(userOk && passOk)) {
    throw new WebhookRejected('signature');
  }
}

/**
 * Verifies a Postmark webhook request in constant time before any JSON parsing.
 * Fails closed if no secret/Basic Auth credentials are configured, or if any configured credential fails.
 */
export function verifyPostmarkWebhook(options: PostmarkWebhookOptions, request: WebhookRequest): void {
  let validated: ReturnType<typeof validateWebhookOptions>;
  try {
    validated = validateWebhookOptions(options);
  } catch {
    throw new WebhookRejected('signature');
  }
  if (!validated.hasAuth) {
    throw new WebhookRejected('signature');
  }
  // Evaluate all configured auth mechanisms before throwing to avoid short-circuit timing leaks.
  let secretOk = true;
  if (validated.secret !== undefined) {
    const givenSecret = getHeaderCaseInsensitive(request, validated.secretHeader);
    secretOk = Boolean(givenSecret && givenSecret.length <= MAX_AUTH_HEADER_LENGTH && constantTimeEqual(givenSecret, validated.secret));
  }
  let basicOk = true;
  if (validated.basicUser !== undefined && validated.basicPass !== undefined) {
    const authHeader = getHeaderCaseInsensitive(request, 'authorization');
    try {
      verifyBasicAuth(authHeader, validated.basicUser, validated.basicPass);
    } catch {
      basicOk = false;
    }
  }
  if (!(secretOk && basicOk)) {
    throw new WebhookRejected('signature');
  }
}

function parseOccurredAt(raw: unknown, now: number): { occurredAt: string; stableKey: string } {
  if (typeof raw === 'string' && raw.length > 0 && raw.length <= 64) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      const iso = parsed.toISOString();
      return { occurredAt: iso, stableKey: iso };
    }
  }
  // Never include the fluctuating wall-clock fallback (`now`) in the fallback providerEventId hash key.
  return { occurredAt: new Date(now).toISOString(), stableKey: '' };
}

function requireValidMessageId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ID || hasControlChar(raw)) {
    throw new WebhookRejected('malformed');
  }
  return raw;
}

function buildProviderEventId(
  recordType: string,
  rawId: unknown,
  messageId: string,
  occurredAt: string,
  discriminator = '',
): string {
  const prefix = `pm:${recordType.toLowerCase()}`;
  if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0) {
    return `${prefix}:${rawId}`;
  }
  if (typeof rawId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rawId)) {
    return `${prefix}:${rawId}`;
  }
  const digest = sha256Hex(`${recordType}\0${messageId}\0${occurredAt}\0${discriminator}`).slice(0, 48);
  return `${prefix}:${digest}`;
}

function allowlisted(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && allowed.has(value) ? value : undefined;
}

/**
 * Verifies authentication and normalizes a Postmark webhook payload into Ludy MailEvent records.
 * Unrecorded event types (Click, Open, SubscriptionChange reactivations/ManualSuppression) return [] (200 OK).
 * Never copies recipient addresses, subjects, or SMTP transcripts into MailEvent.detail.
 */
export function parsePostmarkWebhook(
  options: PostmarkWebhookOptions,
  request: WebhookRequest,
  now: number = Date.now(),
): MailEvent[] {
  // Authentication runs strictly before JSON parsing so unauthenticated junk returns 401 rather than 400.
  verifyPostmarkWebhook(options, request);

  if (typeof request.body !== 'string' || request.body.length === 0) {
    throw new WebhookRejected('malformed');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(request.body);
  } catch {
    throw new WebhookRejected('malformed');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WebhookRejected('malformed');
  }
  const payload = raw as Record<string, unknown>;
  const recordType = payload['RecordType'];
  if (typeof recordType !== 'string' || recordType.length === 0 || recordType.length > 64 || hasControlChar(recordType)) {
    throw new WebhookRejected('malformed');
  }

  if (recordType === 'Delivery') {
    const messageId = requireValidMessageId(payload['MessageID']);
    const { occurredAt, stableKey } = parseOccurredAt(payload['DeliveredAt'] ?? payload['ReceivedAt'], now);
    const providerEventId = buildProviderEventId(recordType, payload['ID'], messageId, stableKey);
    return [{ providerEventId, providerMessageId: messageId, kind: 'delivered', occurredAt, detail: {} }];
  }

  if (recordType === 'Bounce') {
    const messageId = requireValidMessageId(payload['MessageID']);
    const { occurredAt, stableKey } = parseOccurredAt(payload['BouncedAt'], now);
    const bounceType = allowlisted(payload['Type'], POSTMARK_BOUNCE_TYPES);
    const rawTypeCode = payload['TypeCode'];
    const typeCode =
      typeof rawTypeCode === 'number' && Number.isSafeInteger(rawTypeCode) && rawTypeCode > 0 && rawTypeCode <= 999_999
        ? rawTypeCode
        : undefined;
    if (
      (bounceType !== undefined && POSTMARK_NON_FAILURE_BOUNCE_TYPES.has(bounceType)) ||
      (bounceType === undefined && typeCode !== undefined && POSTMARK_NON_FAILURE_BOUNCE_TYPE_CODES.has(typeCode))
    ) {
      return [];
    }
    const detail: Record<string, string> = {};
    if (bounceType) detail.bounceType = bounceType;
    if (typeCode !== undefined) detail.bounceTypeCode = String(typeCode);

    let kind: MailEventKind;
    if (bounceType === 'SpamComplaint' || (bounceType === undefined && typeCode === 100001)) {
      kind = 'complaint';
    } else if (
      bounceType === 'HardBounce' ||
      bounceType === 'BadEmailAddress' ||
      (bounceType === undefined && (typeCode === 1 || typeCode === 100000))
    ) {
      kind = 'bounce_hard';
    } else {
      kind = 'bounce_soft';
    }

    const providerEventId = buildProviderEventId(
      recordType,
      payload['ID'],
      messageId,
      stableKey,
      `${bounceType ?? ''}:${typeCode ?? ''}`,
    );
    return [{ providerEventId, providerMessageId: messageId, kind, occurredAt, detail }];
  }

  if (recordType === 'SpamComplaint') {
    const messageId = requireValidMessageId(payload['MessageID']);
    const { occurredAt, stableKey } = parseOccurredAt(payload['BouncedAt'] ?? payload['ReceivedAt'], now);
    const detail: Record<string, string> = {};
    const complaintType = allowlisted(payload['Type'], POSTMARK_BOUNCE_TYPES);
    if (complaintType) detail.type = complaintType;
    const providerEventId = buildProviderEventId(recordType, payload['ID'], messageId, stableKey);
    return [{ providerEventId, providerMessageId: messageId, kind: 'complaint', occurredAt, detail }];
  }

  if (recordType === 'SubscriptionChange') {
    // Only map message-linked HardBounce and SpamComplaint suppressions; reactivations and ManualSuppression
    // return [] so manual suppressions never falsely trip the 0.3% spam complaint guard.
    if (payload['SuppressSending'] !== true) return [];
    const rawMessageId = payload['MessageID'];
    if (rawMessageId === undefined || rawMessageId === null || rawMessageId === '') return [];
    const messageId = requireValidMessageId(rawMessageId);
    const suppressionReason = payload['SuppressionReason'];
    let kind: MailEventKind;
    if (suppressionReason === 'HardBounce') {
      kind = 'bounce_hard';
    } else if (suppressionReason === 'SpamComplaint') {
      kind = 'complaint';
    } else {
      return [];
    }
    const { occurredAt, stableKey } = parseOccurredAt(payload['ChangedAt'], now);
    const detail: Record<string, string> = { suppressionReason };
    const origin = allowlisted(payload['Origin'], POSTMARK_SUBSCRIPTION_ORIGINS);
    if (origin) detail.origin = origin;
    const providerEventId = buildProviderEventId(recordType, payload['ID'], messageId, stableKey, suppressionReason);
    return [{ providerEventId, providerMessageId: messageId, kind, occurredAt, detail }];
  }

  // Click, Open, and any other Postmark event types outside mail_event.kind are acknowledged with 200 OK (queued: 0).
  return [];
}

/** Creates a Postmark outbound mail provider with optional constant-time authenticated webhook support. */
export function createPostmarkProvider(options: PostmarkOptions): MailProvider {
  if (!isPrintableHeaderToken(options.serverToken)) {
    throw new Error('invalid Postmark server token');
  }
  if (!options.from || options.from.trim().length === 0 || hasControlChar(options.from)) {
    throw new Error('invalid Postmark sender address');
  }
  if (options.messageStream !== undefined && !POSTMARK_MESSAGE_STREAM_PATTERN.test(options.messageStream)) {
    throw new Error('invalid Postmark message stream');
  }
  if (options.broadcastMessageStream !== undefined && !POSTMARK_MESSAGE_STREAM_PATTERN.test(options.broadcastMessageStream)) {
    throw new Error('invalid Postmark broadcast message stream');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
    throw new Error('invalid Postmark timeout');
  }

  const webhook = validateWebhookOptions(options);
  const url = new URL(POSTMARK_API_URL);
  if (url.protocol !== 'https:' || !POSTMARK_ALLOWED_HOSTS.has(url.hostname) || url.port !== '' || url.pathname !== '/email') {
    throw new Error('Postmark requests go to api.postmarkapp.com only');
  }
  const fetchImpl = options.fetch ?? fetch;
  const webhookOptions: PostmarkWebhookOptions = {
    webhookSecret: options.webhookSecret,
    webhookSecretHeader: options.webhookSecretHeader,
    webhookUsername: options.webhookUsername,
    webhookPassword: options.webhookPassword,
  };

  return {
    name: 'postmark',
    enabled: true,
    sendRetrySafety: 'never',
    async send(mail) {
      const payload = buildPostmarkPayload(mail, options);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-postmark-server-token': options.serverToken,
          },
          body: JSON.stringify(payload),
        });
      } catch (error) {
        // Postmark may have already accepted the mail; never expose error.message or server token.
        return {
          status: 'unknown',
          code: error instanceof Error && error.name === 'TimeoutError' ? 'POSTMARK_TIMEOUT' : 'POSTMARK_NETWORK',
        };
      }
      // Postmark tracks suppressions per Message Stream: a 406 on a dedicated broadcast stream only suppresses
      // marketing mail and must not block invoices or other transactional mail on the transactional stream.
      const usedDedicatedBroadcastStream =
        mail.stream === 'marketing' &&
        options.broadcastMessageStream !== undefined &&
        options.broadcastMessageStream !== (options.messageStream ?? 'outbound');
      return classifyPostmarkResponse(response, usedDedicatedBroadcastStream ? 'marketing' : 'all');
    },
    ...(webhook.hasAuth
      ? { parseWebhook: (request: WebhookRequest, now?: number) => parsePostmarkWebhook(webhookOptions, request, now) }
      : {}),
  };
}

/**
 * Verifies a Postmark Server API Token with a read-only GET https://api.postmarkapp.com/server call.
 * Never logs or returns raw credentials or provider error messages.
 */
export async function testPostmarkConnection(options: {
  serverToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<EmailProviderHealthCheckResult> {
  if (!isPrintableHeaderToken(options.serverToken)) {
    return { ok: false, status: 'auth_error', code: 'POSTMARK_INVALID_TOKEN' };
  }
  const url = new URL(POSTMARK_SERVER_API_URL);
  if (url.protocol !== 'https:' || !POSTMARK_ALLOWED_HOSTS.has(url.hostname) || url.port !== '' || url.pathname !== '/server') {
    throw new Error('Postmark requests go to api.postmarkapp.com only');
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/json',
        'x-postmark-server-token': options.serverToken,
      },
    });
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      code: error instanceof Error && error.name === 'TimeoutError' ? 'POSTMARK_TIMEOUT' : 'POSTMARK_NETWORK',
    };
  }
  if (response.ok) {
    await cancelResponseBody(response);
    return { ok: true, status: 'ok', code: 'POSTMARK_OK' };
  }
  if (response.status >= 300 && response.status < 400) {
    await cancelResponseBody(response);
    return { ok: false, status: 'error', code: 'POSTMARK_REDIRECT' };
  }
  if (response.status === 401 || response.status === 403) {
    await cancelResponseBody(response);
    return { ok: false, status: 'auth_error', code: `POSTMARK_${response.status}` };
  }
  if (response.status === 422) {
    const body = await readBoundedJson(response, MAX_ERROR_BODY_BYTES);
    const rawCode = body?.ErrorCode;
    const errorCode =
      typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode > 0 && rawCode <= 999_999 ? rawCode : undefined;
    const code = errorCode !== undefined ? `POSTMARK_422_${errorCode}` : 'POSTMARK_422';
    if (errorCode === 10 || errorCode === 405) {
      return { ok: false, status: 'auth_error', code };
    }
    return { ok: false, status: 'error', code };
  }
  await cancelResponseBody(response);
  return { ok: false, status: 'error', code: `POSTMARK_${response.status}` };
}
