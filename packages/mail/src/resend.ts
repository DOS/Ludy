// Resend (https://resend.com), the first HTTP provider (issue #539). Picked over Amazon SES and Postmark because:
// - a send takes an Idempotency-Key that Resend honours for 24 hours, so a transactional retry after a timeout is not
//   delivered twice (SES has no such key; Postmark neither);
// - its webhooks are signed (Svix: HMAC-SHA256 over id, timestamp and body), checked here without network calls
//   (SES signs through SNS, whose certificate must be fetched; Postmark offers only basic auth).
// Requests go to api.resend.com only (the FQDN allowlist, until the egress policy of ADR-0016 exists).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { buildOutboundHeaders, isSafeSenderAddress } from './headers.ts';
import {
  type EmailProviderHealthCheckResult,
  type MailEvent,
  type MailEventKind,
  type MailProvider,
  type SendResult,
  WebhookRejected,
  type WebhookRequest,
} from './types.ts';

const API = 'https://api.resend.com/emails';
const DOMAINS_API = 'https://api.resend.com/domains';
const HOSTS = new Set(['api.resend.com']);
// Svix refuses deliveries older or newer than five minutes, which bounds replays of a captured request.
const TOLERANCE_MS = 5 * 60_000;
const MAX_ID = 255;

export interface ResendOptions {
  apiKey: string;
  from: string;
  // whsec_<base64>, from the webhook's page in Resend; unset, webhooks are refused.
  webhookSecret?: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

// The idempotency key of a mail: its Message-ID, unique per mail_message row and kept across attempts.
function idempotencyKey(messageId: string): string {
  return `crove:${messageId.replace(/^<|>$/g, '')}`.slice(0, 256);
}

function retryAfterMs(response: Response): number | undefined {
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
}

const MAX_ERROR_BODY_BYTES = 4096;

async function readBoundedErrorJson(response: Response): Promise<{ name?: string; message?: string } | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        const remaining = MAX_ERROR_BODY_BYTES - total;
        chunks.push(value.byteLength <= remaining ? value : value.subarray(0, remaining));
        total += Math.min(value.byteLength, remaining);
      }
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (total === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    return {
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...(typeof rec.message === 'string' ? { message: rec.message } : {}),
    };
  } catch {
    return null;
  }
}

async function classifyResponse(response: Response): Promise<SendResult> {
  const code = `RESEND_${response.status}`;
  if (response.ok) {
    const body = (await response.json().catch(() => null)) as { id?: unknown } | null;
    const id = typeof body?.id === 'string' && body.id.length > 0 && body.id.length <= MAX_ID ? body.id : undefined;
    return id ? { status: 'accepted', providerMessageId: id } : { status: 'accepted' };
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => undefined);
    const wait = retryAfterMs(response);
    return { status: 'rejected', error: 'rate_limited', code, ...(wait ? { retryAfterMs: wait } : {}) };
  }
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    return { status: 'rejected', error: 'auth', code };
  }
  if (response.status === 403) {
    const errBody = await readBoundedErrorJson(response);
    const errName = (errBody?.name ?? '').toLowerCase();
    const errMsg = (errBody?.message ?? '').toLowerCase();
    // Resend returns 403 validation_error when the sender domain is not verified in the org's Resend account;
    // classify distinctly as unverified_sender so sender-identity rejections stay scoped to that message
    // instead of pausing the org's entire BYO provider account.
    if (errName === 'validation_error' || errMsg.includes('domain is not verified') || errMsg.includes('not verified')) {
      return { status: 'rejected', error: 'unverified_sender', code: 'RESEND_DOMAIN_NOT_VERIFIED' };
    }
    return { status: 'rejected', error: 'auth', code };
  }
  await response.body?.cancel().catch(() => undefined);
  // 409: a request with the same idempotency key is still being processed; the retry gets its answer.
  if (response.status === 409) return { status: 'rejected', error: 'transient', code };
  if (response.status >= 500) return { status: 'unknown', code };
  return { status: 'rejected', error: 'bad_request', code };
}

const EVENT_KINDS: Record<string, MailEventKind | 'bounce'> = {
  'email.delivered': 'delivered',
  'email.delivery_delayed': 'deferred',
  'email.complained': 'complaint',
  'email.bounced': 'bounce',
};

function header(request: WebhookRequest, name: string): string {
  const value = request.headers[name];
  if (!value) throw new WebhookRejected('signature');
  return value;
}

/** Checks a Svix signature (the scheme Resend's webhooks use) or throws WebhookRejected. */
export function verifySvix(secret: string, request: WebhookRequest, now: number = Date.now()): string {
  const id = header(request, 'svix-id');
  const timestamp = header(request, 'svix-timestamp');
  const signatures = header(request, 'svix-signature');
  const seconds = Number(timestamp);
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now - seconds * 1000) > TOLERANCE_MS) throw new WebhookRejected('stale');
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  if (key.length === 0) throw new WebhookRejected('signature');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${request.body}`).digest();
  // "v1,<base64> v1,<base64>": any one matching signature is enough (Svix sends several while a secret rotates).
  const match = signatures.split(' ').some((entry) => {
    const [version, value] = entry.split(',', 2);
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!match) throw new WebhookRejected('signature');
  return id;
}

function bounded(value: unknown, max = 64): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, max) : undefined;
}

// One webhook delivery is one event. Event types E2 does not record (sent, opened, clicked) return no event.
export function parseResendWebhook(secret: string, request: WebhookRequest, now: number = Date.now()): MailEvent[] {
  const eventId = verifySvix(secret, request, now);
  let payload: { type?: unknown; created_at?: unknown; data?: { email_id?: unknown; created_at?: unknown; bounce?: { type?: unknown; subType?: unknown } } };
  try {
    payload = JSON.parse(request.body) as typeof payload;
  } catch {
    throw new WebhookRejected('malformed');
  }
  const mapped = typeof payload.type === 'string' ? EVENT_KINDS[payload.type] : undefined;
  if (!mapped) return [];
  const messageId = payload.data?.email_id;
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > MAX_ID || eventId.length > MAX_ID) throw new WebhookRejected('malformed');
  const at = new Date(typeof payload.data?.created_at === 'string' ? payload.data.created_at : typeof payload.created_at === 'string' ? payload.created_at : now);
  const occurredAt = Number.isNaN(at.getTime()) ? new Date(now).toISOString() : at.toISOString();
  const detail: Record<string, string> = {};
  let kind: MailEventKind;
  if (mapped === 'bounce') {
    const type = bounded(payload.data?.bounce?.type);
    const subType = bounded(payload.data?.bounce?.subType);
    if (type) detail.bounceType = type;
    if (subType) detail.bounceSubType = subType;
    // Only a bounce Resend calls permanent stops all mail to the address; an undetermined one is treated as soft.
    kind = type === 'Permanent' ? 'bounce_hard' : 'bounce_soft';
  } else {
    kind = mapped;
  }
  return [{ providerEventId: eventId, providerMessageId: messageId, kind, occurredAt, detail }];
}

// "Name <address>" with the org's display name over the configured address (#2439); the name is cleaned as the SMTP provider's is.
function resendFrom(from: string, name: string): string {
  const address = /<([^<>\s]+)>/.exec(from)?.[1] ?? from.trim();
  // oxlint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f"<>\\,;]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return clean ? `${clean} <${address}>` : from;
}

export function createResendProvider(options: ResendOptions): MailProvider {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const url = new URL(API);
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) throw new Error('Resend requests go to api.resend.com only');
  return {
    name: 'resend',
    enabled: true,
    sendRetrySafety: 'idempotent',
    async send(mail) {
      const outboundHeaders = buildOutboundHeaders(mail);
      const customHeaders = {
        ...(mail.messageId ? { 'Message-ID': mail.messageId } : {}),
        ...(mail.inReplyTo ? { 'In-Reply-To': mail.inReplyTo } : {}),
        ...(mail.references?.length ? { References: mail.references.join(' ') } : {}),
        ...outboundHeaders,
      };
      const baseFrom = mail.fromAddress && isSafeSenderAddress(mail.fromAddress) ? mail.fromAddress : options.from;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            ...(mail.messageId ? { 'idempotency-key': idempotencyKey(mail.messageId) } : {}),
          },
          body: JSON.stringify({
            from: mail.fromName ? resendFrom(baseFrom, mail.fromName) : baseFrom,
            to: [mail.to],
            subject: mail.subject,
            text: mail.text,
            html: mail.html,
            ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
            ...(mail.attachments?.length
              ? { attachments: mail.attachments.map((a) => ({ filename: a.filename, content_type: a.contentType, content: (typeof a.content === 'string' ? Buffer.from(a.content, 'utf8') : Buffer.from(a.content)).toString('base64') })) }
              : {}),
            ...(Object.keys(customHeaders).length > 0 ? { headers: customHeaders } : {}),
          }),
        });
      } catch (error) {
        // The request may have reached Resend: the outcome is unknown.
        return { status: 'unknown', code: error instanceof Error && error.name === 'TimeoutError' ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK' };
      }
      return classifyResponse(response);
    },
    ...(options.webhookSecret
      ? { parseWebhook: (request: WebhookRequest, now?: number) => parseResendWebhook(options.webhookSecret as string, request, now) }
      : {}),
  };
}

function isPrintableResendKey(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

async function readBoundedDomainsJson(response: Response, maxBytes = 128 * 1024): Promise<Array<{ name?: unknown; status?: unknown }> | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (total === 0) return null;
  try {
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(merged)) as { data?: unknown };
    return Array.isArray(parsed?.data) ? (parsed.data as Array<{ name?: unknown; status?: unknown }>) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a Resend API key with a read-only GET https://api.resend.com/domains call.
 * When expectedDomain or expectedDomains is provided, checks that every named domain is listed
 * with status 'verified' in Resend.
 * Never logs or returns raw credentials or provider error messages.
 */
export async function testResendConnection(options: {
  apiKey: string;
  expectedDomain?: string | null;
  expectedDomains?: string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<EmailProviderHealthCheckResult> {
  if (!isPrintableResendKey(options.apiKey)) {
    return { ok: false, status: 'auth_error', code: 'RESEND_INVALID_KEY' };
  }
  const url = new URL(DOMAINS_API);
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.port !== '' || url.pathname !== '/domains') {
    throw new Error('Resend requests go to api.resend.com only');
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${options.apiKey}`,
      },
    });
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      code: error instanceof Error && error.name === 'TimeoutError' ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK',
    };
  }
  if (response.ok) {
    const requiredDomains = Array.from(
      new Set(
        [...(options.expectedDomain ? [options.expectedDomain] : []), ...(options.expectedDomains ?? [])]
          .map((d) => d.trim().toLowerCase())
          .filter((d) => d.length > 0),
      ),
    );
    if (requiredDomains.length > 0) {
      const domains = await readBoundedDomainsJson(response);
      if (!domains) {
        return { ok: false, status: 'error', code: 'RESEND_DOMAIN_CHECK_FAILED' };
      }
      const verifiedSet = new Set(
        domains
          .filter(
            (d): d is { name: string; status: string } =>
              typeof d?.name === 'string' &&
              typeof d?.status === 'string' &&
              d.status.trim().toLowerCase() === 'verified',
          )
          .map((d) => d.name.trim().toLowerCase()),
      );
      if (requiredDomains.some((expected) => !verifiedSet.has(expected))) {
        return { ok: false, status: 'error', code: 'RESEND_DOMAIN_NOT_VERIFIED' };
      }
    } else {
      await response.body?.cancel().catch(() => undefined);
    }
    return { ok: true, status: 'ok', code: 'RESEND_OK' };
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, status: 'error', code: 'RESEND_REDIRECT' };
  }
  if (response.status === 401 || response.status === 403) {
    const errBody = await readBoundedErrorJson(response);
    // Resend's least-privilege sending-only API keys return 401/403 with name = 'restricted_api_key' on GET /domains;
    // the key itself is valid and authenticated for sending.
    if (errBody?.name?.toLowerCase() === 'restricted_api_key') {
      return { ok: true, status: 'ok', code: 'RESEND_SEND_ONLY_OK' };
    }
    return { ok: false, status: 'auth_error', code: `RESEND_${response.status}` };
  }
  await response.body?.cancel().catch(() => undefined);
  return { ok: false, status: 'error', code: `RESEND_${response.status}` };
}
