// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP+SSE relay for external AI coworker chat (#5682, Refs #5673).
// Enforces session auth, tenant membership, server-derived OAuth (issuer, subject) binding,
// vy.use permission, active org entitlement, all 4 kill-switch scopes, AiMeter budget checks,
// per-member active-turn concurrency limits, and sanitized SSE output.
import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  EXTERNAL_AGENT_CONNECTORS,
  EXTERNAL_AGENT_ENTITY_TYPES,
  EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE,
  EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES,
  EXTERNAL_AGENT_TOOL_LABEL_MAX,
  EXTERNAL_AGENT_TOOL_RAW_TEXT_MAX,
  EXTERNAL_AGENT_TOOL_REFS_MAX,
  EXTERNAL_AGENT_TOOL_SUMMARY_MAX,
  ExternalAgentHttpError,
  ExternalAgentNotConfiguredError,
  ExternalAgentStreamError,
  ExternalAgentValidationError,
  gatewayRoleForCoworkerKey,
  NOOP_AGENT_PROVISIONING_PORT,
  NOOP_EXTERNAL_AGENT_CHAT_PORT,
  type AgentProvisioningPort,
  type AiMeter,
  type ExternalAgentChatPort,
  type ExternalAgentScope,
  type ExternalAgentStreamEvent,
  withAiScope,
} from '@ludy/agent';
import { ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import {
  COWORKER_ATTACHMENT_MAX_PER_TURN,
  COWORKER_EXTERNAL_ID_MAX_LEN,
  COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT,
  COWORKER_THREAD_CACHED_TOOL_RESULTS_MAX_COUNT,
  PAID_COWORKER_KEYS,
  assertPaidCoworkerBillingEntitled,
  resolveCoworkerBillingSnapshot,
  sanitizeCoworkerThreadTitle,
  windowCachedEvents,
  zBoundedExternalId,
  zCoworkerAttachmentWorkflowTarget,
  zCoworkerEntitlementStatus,
  zCoworkerExternalGrantMode,
  zCoworkerKey,
  type CoworkerAttachmentForDispatch,
  type CoworkerAttachmentForTurn,
  type CoworkerAttachmentView,
  type CoworkerBillingSnapshotPort,
  type CoworkerCachedEvent,
  type CoworkerChatPreflightResult,
  type CoworkerEntitlementView,
  type CoworkerMcpStatusView,
  type CoworkerThreadView,
} from '@ludy/kernel';
import { COWORKER_ROSTER, HR_CV_MAX_BYTES, plainLine, zId, type UploadPurpose } from '@ludy/kernel-contract';
import {
  DomainError,
  coworkerAttachmentKey,
  putFile,
  readVerified,
  sha256Hex,
  type BlobStore,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import { hrCvBlobKey } from '@ludy/mod-hr';
import { signDocxBlobKey } from '@ludy/mod-sign';
import { z } from 'zod';
import { guardAiMeter } from './ai-meter.ts';
import { actorOf, type AuthUser } from './auth.ts';
import { ConcurrencyLimiter } from './concurrency.ts';
import { isAllowedAppOrigin, type Config } from './config.ts';
import { redact } from './log.ts';
import {
  ATTACHMENT_TURN_USER_TEXT_MAX_BYTES,
  ATTACHMENT_UPLOAD_MAX_BODY_BYTES,
  assertWorkflowMimeAllowed,
  buildFramedTurnMessage,
  extractCoworkerAttachment,
  loadTurnImages,
  moduleForWorkflowTarget,
  validateCoworkerAttachmentUpload,
  withVisionCopy,
} from './coworker-chat-attachments.ts';
import {
  appendFirstPartyOrgContext,
  buildFirstPartyVyOrgContext,
  stripAttachmentBodiesForCache,
  stripFirstPartyOrgContext,
} from './coworker-chat-org-context.ts';
import {
  analyzeCompanyDossier,
  getSharedTaxLookupLimiter,
  getSharedWebsiteProbe,
} from './crm-company-dossier.ts';
import { RateLimiter } from './rate-limit.ts';
import { getRuntimeExtractClient } from './hr-id-ocr.ts';
import { getPartyTaxLookupAdapter } from './tax-lookup-casso.ts';

const SUBJECT_MAX_LEN = 256;
const STEALTH_AND_CF_RE = /(?![\t\n\r])\p{Cc}|\p{Cf}|[\u{E0000}-\u{E007F}]/gu;

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const DEFAULT_CONCURRENT_TURNS_TOTAL = 64;
const DEFAULT_CONCURRENT_TURNS_PER_MEMBER = 2;
const TURN_BUSY_RETRY_SECONDS = 2;
const MAX_RETRY_AFTER_SECONDS = 60;
const DEFINITIVE_PROVISION_REFUSAL_CODES = new Set(['provision_limit_reached', 'app_not_provisionable']);
const TURN_BUSY_UPSTREAM_CODES = new Set(['session_busy', 'run_not_active']);
// Allowlist of known machine-readable gateway/stream error codes safe to record in structured server warnings.
// Upstream gateways may place free-text prose or sensitive identifiers in `error`; anything outside this list is
// collapsed to `'unrecognized'` so logs never capture tokens, prompts, UUIDs, or PII.
const KNOWN_UPSTREAM_ERROR_CODES = new Set([
  'session_busy',
  'run_not_active',
  'payment_required',
  'insufficient_credits',
  'billing_required',
  'quota_exceeded',
  'provision_limit_reached',
  'app_not_provisionable',
  'invalid_request',
  'invalid_grant',
  'invalid_token',
  'invalid_client',
  'unauthorized',
  'forbidden',
  'not_found',
  'session_not_found',
  'agent_not_found',
  'rate_limited',
  'too_many_requests',
  'timeout',
  'gateway_timeout',
  'upstream_error',
  'upstream_reset',
  'stream_error',
  'stream_aborted',
  'stream_timeout',
  'internal_error',
  'service_unavailable',
  'unprocessable_entity',
  'unprocessable_payload',
  'bad_request',
  'conflict',
]);
// Interactive provisioning rate limits (#7289): reserve headroom inside the gateway's 30 calls/min app budget
// while preventing a single org from starving other tenants or the background sweep.
// Enable costs 1 token (POST); disable costs 2 tokens (GET + DELETE). With the sweep capped at 20 calls/min,
// 5 weighted tokens/min (burst + refill <= 10 calls/min) keeps total app traffic within 30 calls/min.
const DEFAULT_PROVISION_PER_ORG_PER_MINUTE = 4;
const DEFAULT_PROVISION_APP_PER_MINUTE = 5;
const DEFAULT_ATTACHMENT_UPLOADS_PER_MEMBER_PER_MINUTE = 15;
const DEFAULT_CONCURRENT_ATTACHMENT_EXTRACTIONS_TOTAL = 16;
const DEFAULT_CONCURRENT_ATTACHMENT_EXTRACTIONS_PER_MEMBER = 2;
const EVENT_CACHE_BG_REFRESH_MIN_AGE_MS = 15_000;
const EVENT_CACHE_BG_REFRESH_TIMEOUT_MS = 25_000;
const EVENT_CACHE_BG_REFRESH_MAX_ENTRIES = 2_048;
const CACHED_EVENT_DELTA_MAX_CHARS = 65_536;
const CACHED_EVENT_TEXT_MAX_CHARS = 131_072;

function toCacheableEvents(
  events: readonly ExternalAgentStreamEvent[],
  expectedSessionId: string,
): CoworkerCachedEvent[] {
  // A tool call is live progress only: its label moves to the result, and the result is what the cache keeps.
  // In order, because a gateway may use the same call id again in a later turn.
  const toolLabels = new Map<string, string>();
  const kept: ExternalAgentStreamEvent[] = [];
  for (const event of events) {
    if (event.type === 'agent.tool_call') {
      toolLabels.set(event.toolCallId, event.tool);
    } else if (event.type === 'agent.tool_result') {
      const tool = event.tool ?? toolLabels.get(event.toolCallId);
      toolLabels.delete(event.toolCallId);
      kept.push(tool !== undefined ? { ...event, tool } : event);
    } else {
      kept.push(event);
    }
  }
  const windowed = windowCachedEvents(kept);
  const out: CoworkerCachedEvent[] = [];
  for (let i = 0; i < windowed.length; i += 1) {
    const sanitized = sanitizeStreamEvent(windowed[i]!, expectedSessionId);
    switch (sanitized.type) {
      case 'agent.tool_call':
        break;
      case 'agent.message_delta':
        out.push({
          ...sanitized,
          delta: sanitized.delta.slice(0, CACHED_EVENT_DELTA_MAX_CHARS),
        });
        break;
      case 'agent.message_snapshot':
        out.push({
          ...sanitized,
          text: sanitized.text.slice(0, CACHED_EVENT_TEXT_MAX_CHARS),
        });
        break;
      case 'agent.message': {
        const safeMessageId =
          sanitized.messageId.length > 0
            ? sanitized.messageId
            : sanitized.eventId && sanitized.eventId.length > 0
              ? sanitized.eventId
              : `cached-${i}`;
        const safeText =
          sanitized.role === 'user'
            ? stripAttachmentBodiesForCache(sanitized.text)
            : sanitized.text;
        out.push({
          ...sanitized,
          messageId: safeMessageId.slice(0, COWORKER_EXTERNAL_ID_MAX_LEN),
          text: safeText.slice(0, CACHED_EVENT_TEXT_MAX_CHARS),
        });
        break;
      }
      default:
        out.push(sanitized);
        break;
    }
  }
  return out;
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
  'x-content-type-options': 'nosniff',
} as const;

const zPutEntitlementBody = z.object({
  status: zCoworkerEntitlementStatus,
  externalAgentId: zBoundedExternalId.nullable().optional(),
  externalGrantId: zBoundedExternalId.nullable().optional(),
  externalGrantMode: zCoworkerExternalGrantMode.optional(),
});

const zCreateThreadBody = z
  .object({
    title: z.string().max(1000).nullable().optional(),
    taskId: zId.nullable().optional(),
    proposalId: zId.nullable().optional(),
    channelId: zId.nullable().optional(),
  })
  .refine((val) => !(val.taskId && val.proposalId), 'cannot bind both taskId and proposalId');

const zUpdateThreadBody = z
  .object({
    title: z.string().max(1000).nullable().optional(),
    archived: z.boolean().optional(),
    pinned: z.boolean().optional(),
    taskId: zId.nullable().optional(),
    proposalId: zId.nullable().optional(),
    channelId: zId.nullable().optional(),
  })
  .refine(
    (val) =>
      val.title !== undefined ||
      val.archived !== undefined ||
      val.pinned !== undefined ||
      val.taskId !== undefined ||
      val.proposalId !== undefined ||
      val.channelId !== undefined,
    'at least one field is required',
  )
  .refine((val) => !(val.taskId && val.proposalId), 'cannot bind both taskId and proposalId');

const zSendMessageBody = z
  .object({
    text: z
      .string()
      .refine((value) => Buffer.byteLength(value, 'utf8') <= EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES, `Message text must be at most ${EXTERNAL_AGENT_MESSAGE_TEXT_MAX_BYTES} UTF-8 bytes`)
      .optional(),
    attachmentIds: z.array(zId).max(COWORKER_ATTACHMENT_MAX_PER_TURN).optional(),
    idempotencyKey: z
      .string()
      .regex(EXTERNAL_AGENT_IDEMPOTENCY_KEY_RE, 'invalid idempotencyKey')
      .optional(),
  })
  .superRefine((val, issueCtx) => {
    const hasAttachments = (val.attachmentIds?.length ?? 0) > 0;
    const textBytes = Buffer.byteLength(val.text ?? '', 'utf8');
    if (!hasAttachments && textBytes < 1) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['text'],
        message: 'Message text is required when no attachments are provided',
      });
    }
    if (hasAttachments && textBytes > ATTACHMENT_TURN_USER_TEXT_MAX_BYTES) {
      issueCtx.addIssue({
        code: 'custom',
        path: ['text'],
        message: `Message text must be at most ${ATTACHMENT_TURN_USER_TEXT_MAX_BYTES} UTF-8 bytes when attachments are included`,
      });
    }
  });

const zDispatchAttachmentBody = z.strictObject({
  target: zCoworkerAttachmentWorkflowTarget,
  targetParams: z
    .strictObject({
      partyId: zId.optional(),
      dealId: zId.optional(),
      legalEntityId: zId.optional(),
      openingId: zId.optional(),
    })
    .optional(),
});

const zInterruptBody = z.object({
  runId: zBoundedExternalId.optional(),
});

export interface CoworkerChatRouteDeps {
  config: Config;
  runtime: Runtime;
  externalAgentChat: ExternalAgentChatPort;
  agentProvisioning?: AgentProvisioningPort | undefined;
  billingSnapshot?: CoworkerBillingSnapshotPort | undefined;
  aiMeter?: ((actor: UserActor) => AiMeter) | undefined;
  turnSlots?: ConcurrencyLimiter | undefined;
  provisionOrgLimiter?: RateLimiter | undefined;
  provisionAppLimiter?: RateLimiter | undefined;
  store?: BlobStore | undefined;
  extract?: ExtractClient | undefined;
  requireAppOn?: ((orgId: string, module: string) => Promise<boolean>) | undefined;
  ingestFile?: (
    user: AuthUser,
    orgId: string,
    name: string,
    bytes: Uint8Array,
    sha256?: string,
    purpose?: UploadPurpose,
    legalEntityId?: string,
  ) => Promise<{ fileId: string; duplicate: boolean }>;
  attachmentUploadLimiter?: RateLimiter | undefined;
  attachmentExtractSlots?: ConcurrencyLimiter | undefined;
  problem: (c: Context, error: unknown) => Response;
}

export interface VerifiedMemberOauthSubject {
  issuer: string;
  subject: string;
}

function buildExternalAgentScope(
  entitlement: Pick<CoworkerEntitlementView, 'externalGrantMode'> & { externalGrantId: string },
  verified: VerifiedMemberOauthSubject,
): ExternalAgentScope {
  if (entitlement.externalGrantMode === 'company') {
    return { grantId: entitlement.externalGrantId };
  }
  return {
    grantId: entitlement.externalGrantId,
    memberId: verified.subject,
  };
}

function stripSseStealthControls(text: string): string {
  return text.replace(STEALTH_AND_CF_RE, '');
}

/**
 * Resolves the authenticated member's verified OAuth (issuer, subject) strictly server-side from AuthUser.
 * Never reads client headers/bodies and fails closed for extension tokens or unverified accounts.
 */
export function resolveVerifiedMemberSubject(
  user: AuthUser,
  expectedIssuer: string,
): VerifiedMemberOauthSubject {
  if (user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
  const issuer = typeof user.issuer === 'string' ? user.issuer.trim() : '';
  const subject = typeof user.subject === 'string' ? user.subject.trim() : '';
  if (
    issuer === '' ||
    subject === '' ||
    issuer !== expectedIssuer ||
    subject.length > SUBJECT_MAX_LEN ||
    hasAsciiControlChars(issuer) ||
    hasAsciiControlChars(subject)
  ) {
    throw new DomainError(
      'OAUTH_IDENTITY_REQUIRED',
      403,
      'Tài khoản cần đăng nhập hợp lệ để trò chuyện với đồng nghiệp AI',
    );
  }
  return { issuer, subject };
}

function assertAllowedBrowserOrigin(c: Context, config: Config): void {
  const origin = c.req.header('origin');
  if (origin !== undefined) {
    const reqOrigin = new URL(c.req.url).origin;
    if (!isAllowedAppOrigin(origin, config, reqOrigin)) {
      throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
    }
    return;
  }
  if (c.req.header('sec-fetch-site') === 'cross-site') {
    throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
  }
}

function requireParamOrgId(c: Context): string {
  const parsed = zId.safeParse(c.req.param('orgId'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tổ chức này');
  }
  return parsed.data;
}

function requireParamCoworkerKey(c: Context) {
  const parsed = zCoworkerKey.safeParse(c.req.param('key'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đồng nghiệp AI này');
  }
  return parsed.data;
}

function requireParamThreadId(c: Context): string {
  const parsed = zId.safeParse(c.req.param('threadId'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
  }
  return parsed.data;
}

function requireParamAttachmentId(c: Context): string {
  const parsed = zId.safeParse(c.req.param('attachmentId'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
  }
  return parsed.data;
}

function requireVyAttachmentCoworkerKey(c: Context): 'gm' {
  const key = requireParamCoworkerKey(c);
  if (key !== 'gm') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ trợ lý Vy mới hỗ trợ đính kèm tệp trong cuộc trò chuyện');
  }
  return key;
}

async function readOptionalJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim().length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DomainError('INVALID', 422, 'Dữ liệu JSON không hợp lệ');
  }
}

function sanitizeUpstreamCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const cleaned = trimmed.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64).toLowerCase();
  if (cleaned.length === 0) return null;
  return KNOWN_UPSTREAM_ERROR_CODES.has(cleaned) ? cleaned : 'unrecognized';
}

function logExternalAgentError(
  meta: {
    route: string;
    orgId?: string | undefined;
    coworkerKey?: string | undefined;
  },
  error: unknown,
): void {
  if (!(error instanceof ExternalAgentHttpError) && !(error instanceof ExternalAgentStreamError)) {
    return;
  }
  const parsedOrgId = zId.safeParse(meta.orgId);
  const parsedCoworkerKey = zCoworkerKey.safeParse(meta.coworkerKey);
  const orgIdPrefix = parsedOrgId.success ? parsedOrgId.data.slice(0, 8) : null;
  const coworkerKey = parsedCoworkerKey.success ? parsedCoworkerKey.data : null;
  const upstreamStatus = error instanceof ExternalAgentHttpError ? error.status : 'stream';
  const upstreamCode =
    error instanceof ExternalAgentHttpError
      ? sanitizeUpstreamCode(error.errorCode)
      : sanitizeUpstreamCode(error.code);
  console.warn('[coworker-chat] external agent error', {
    route: meta.route,
    orgIdPrefix,
    coworkerKey,
    upstreamStatus,
    upstreamCode,
  });
}

function coworkerChatError(
  error: unknown,
): { domainError: unknown; retryAfterSeconds?: number } {
  if (error instanceof DomainError) return { domainError: error };
  if (error instanceof ExternalAgentNotConfiguredError) {
    return {
      domainError: new DomainError(
        'EXTERNAL_AGENT_NOT_CONFIGURED',
        503,
        'Tính năng đồng nghiệp AI chưa được cấu hình trên máy chủ này',
      ),
    };
  }
  if (error instanceof ExternalAgentValidationError) {
    return { domainError: new DomainError('INVALID', 422, 'Yêu cầu trò chuyện không hợp lệ') };
  }
  if (error instanceof AiBudgetExhaustedError) {
    return {
      domainError: new DomainError(
        'AI_BUDGET_EXHAUSTED',
        422,
        'Vy đang tạm dừng hoặc đã hết ngân sách tháng này; sổ sách và mọi việc không cần AI vẫn chạy bình thường',
      ),
    };
  }
  if (error instanceof AiMeterMissingError) {
    return { domainError: new DomainError('AI_METER_MISSING', 503, 'Bộ đếm ngân sách AI chưa sẵn sàng') };
  }
  if (error instanceof ExternalAgentHttpError) {
    if (error.status === 401 || error.status === 403) {
      return { domainError: new DomainError('EXTERNAL_AGENT_AUTH_FAILED', 503, 'Không thể xác thực với cổng đồng nghiệp AI') };
    }
    if (error.status === 402) {
      return {
        domainError: new DomainError(
          'EXTERNAL_AGENT_BILLING_REQUIRED',
          402,
          'Tài khoản cổng đồng nghiệp AI đã hết hạn mức hoặc chưa sẵn sàng thanh toán',
        ),
      };
    }
    if (error.status === 404) {
      return { domainError: new DomainError('EXTERNAL_AGENT_NOT_FOUND', 404, 'Không tìm thấy phiên hoặc tác tử AI bên ngoài') };
    }
    if (error.status === 408 || error.status === 504) {
      return { domainError: new DomainError('EXTERNAL_AGENT_TIMEOUT', 503, 'Cổng đồng nghiệp AI phản hồi quá thời gian') };
    }
    if (error.status === 409) {
      const normalizedCode = typeof error.errorCode === 'string' ? error.errorCode.trim().toLowerCase() : null;
      if (normalizedCode !== null && TURN_BUSY_UPSTREAM_CODES.has(normalizedCode)) {
        const retryAfterSeconds =
          error.retryAfterMs !== null && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
            ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(error.retryAfterMs / 1000)))
            : TURN_BUSY_RETRY_SECONDS;
        return {
          domainError: new DomainError(
            'CHAT_TURN_BUSY',
            409,
            'Vy đang xử lý lượt trước trong cuộc trò chuyện này, hãy đợi vài giây rồi thử lại',
          ),
          retryAfterSeconds,
        };
      }
    }
    if (error.status === 429) {
      const retryAfterSeconds =
        error.retryAfterMs !== null && error.retryAfterMs > 0
          ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
          : 5;
      return {
        domainError: new DomainError('RATE_LIMITED', 429, 'Quá nhiều yêu cầu tới đồng nghiệp AI, hãy thử lại sau'),
        retryAfterSeconds,
      };
    }
    if (error.status >= 400 && error.status < 500) {
      return { domainError: new DomainError('EXTERNAL_AGENT_REJECTED', 422, 'Yêu cầu trò chuyện bị cổng đồng nghiệp AI từ chối') };
    }
    return { domainError: new DomainError('EXTERNAL_AGENT_UNAVAILABLE', 503, 'Cổng đồng nghiệp AI tạm thời không phản hồi') };
  }
  if (error instanceof ExternalAgentStreamError) {
    return { domainError: new DomainError('EXTERNAL_AGENT_STREAM_ERROR', 503, 'Luồng phản hồi từ đồng nghiệp AI bị gián đoạn') };
  }
  return { domainError: error };
}

function sanitizeUsage(
  usage: { inputTokens?: number | undefined; outputTokens?: number | undefined } | undefined,
): { inputTokens?: number | undefined; outputTokens?: number | undefined } | undefined {
  if (!usage) return undefined;
  const inputTokens =
    typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens) && usage.inputTokens >= 0
      ? Math.floor(usage.inputTokens)
      : undefined;
  const outputTokens =
    typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens) && usage.outputTokens >= 0
      ? Math.floor(usage.outputTokens)
      : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

// What `redact` cannot match once a text was cut inside a secret: a JWT without its last part, a URL password without its "@"
// (a port number is not a password).
const CUT_JWT_RE = /\bey[J][A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)*/g;
const CUT_URL_PASSWORD_RE = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]{0,256}):(?!\d{1,5}(?:[/?#\s]|$))[^\s@/]+/gi;

/** One plain line of tool trace: invisible characters dropped, secrets blanked, and only then cut at `max`. */
function toolTraceLine(value: string, max: number): string {
  const redacted = redact(plainLine(value, EXTERNAL_AGENT_TOOL_RAW_TEXT_MAX))
    .replace(CUT_JWT_RE, '[jwt redacted]')
    .replace(CUT_URL_PASSWORD_RE, '$1:[redacted]');
  return plainLine(redacted, max);
}

function sanitizeStreamEvent(event: ExternalAgentStreamEvent, expectedSessionId: string): ExternalAgentStreamEvent {
  const sessionId = expectedSessionId;
  switch (event.type) {
    case 'session.status_running':
      return {
        type: 'session.status_running',
        sessionId,
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
      };
    case 'agent.message_delta':
      return {
        type: 'agent.message_delta',
        sessionId,
        delta: stripSseStealthControls(event.delta),
        ...(event.messageId !== undefined ? { messageId: stripSseStealthControls(event.messageId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
      };
    case 'agent.message_snapshot':
      return {
        type: 'agent.message_snapshot',
        sessionId,
        text: stripSseStealthControls(event.text),
        ...(event.messageId !== undefined ? { messageId: stripSseStealthControls(event.messageId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
      };
    case 'agent.message': {
      const cleanedText = stripSseStealthControls(event.text);
      const usage = sanitizeUsage(event.usage);
      return {
        type: 'agent.message',
        sessionId,
        messageId: stripSseStealthControls(event.messageId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN),
        role: event.role,
        text: event.role === 'user' ? stripFirstPartyOrgContext(cleanedText) : cleanedText,
        ...(event.createdAt !== undefined ? { createdAt: stripSseStealthControls(event.createdAt).slice(0, 64) } : {}),
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case 'agent.tool_call':
    case 'agent.tool_result': {
      const ids = {
        sessionId,
        toolCallId: stripSseStealthControls(event.toolCallId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) || 'tool',
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
      };
      const tool = event.tool !== undefined ? toolTraceLine(event.tool, EXTERNAL_AGENT_TOOL_LABEL_MAX) : '';
      if (event.type === 'agent.tool_call') {
        return { type: 'agent.tool_call', ...ids, tool: tool || 'tool' };
      }
      const summary = event.summary !== undefined ? toolTraceLine(event.summary, EXTERNAL_AGENT_TOOL_SUMMARY_MAX) : '';
      const missingConnector = EXTERNAL_AGENT_CONNECTORS.find((known) => known === event.missingConnector);
      const refs = (event.refs ?? [])
        .filter((ref) => EXTERNAL_AGENT_ENTITY_TYPES.includes(ref.type) && zId.safeParse(ref.id).success)
        .slice(0, EXTERNAL_AGENT_TOOL_REFS_MAX)
        .map((ref) => ({ type: ref.type, id: ref.id }));
      return {
        type: 'agent.tool_result',
        ...ids,
        status: event.status === 'error' ? 'error' : 'ok',
        ...(tool !== '' ? { tool } : {}),
        ...(event.durationMs !== undefined && Number.isFinite(event.durationMs) && event.durationMs >= 0
          ? { durationMs: Math.min(Math.round(event.durationMs), Number.MAX_SAFE_INTEGER) }
          : {}),
        ...(summary !== '' ? { summary } : {}),
        ...(missingConnector !== undefined ? { missingConnector } : {}),
        ...(refs.length > 0 ? { refs } : {}),
      };
    }
    case 'session.status_idle': {
      const usage = sanitizeUsage(event.usage);
      return {
        type: 'session.status_idle',
        sessionId,
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case 'session.error':
      return {
        type: 'session.error',
        sessionId,
        code: stripSseStealthControls(event.code).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN),
        message: stripSseStealthControls(event.message).slice(0, 500),
        ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
        ...(event.runId !== undefined ? { runId: stripSseStealthControls(event.runId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
        ...(event.eventId !== undefined ? { eventId: stripSseStealthControls(event.eventId).slice(0, COWORKER_EXTERNAL_ID_MAX_LEN) } : {}),
      };
  }
}

/** The last `limit` events, with the tool results between them on top: a client that skips those still gets its full page. */
function lastEventsWithTools(events: ExternalAgentStreamEvent[], limit: number): ExternalAgentStreamEvent[] {
  let left = limit;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.type !== 'agent.tool_result' && left-- === 0) return events.slice(i + 1);
  }
  return events;
}

function encodeSseFrame(encoder: TextEncoder, event: ExternalAgentStreamEvent): Uint8Array {
  const idLine = event.eventId ? `id: ${event.eventId.replace(/[\r\n\0]/g, '')}\n` : '';
  return encoder.encode(`${idLine}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

function respondError(
  c: Context,
  problem: (c: Context, error: unknown) => Response,
  error: unknown,
  route: string,
): Response {
  logExternalAgentError(
    { route, orgId: c.req.param('orgId'), coworkerKey: c.req.param('key') },
    error,
  );
  const mapped = coworkerChatError(error);
  if (mapped.retryAfterSeconds !== undefined) {
    c.header('retry-after', String(mapped.retryAfterSeconds));
  }
  return problem(c, mapped.domainError);
}

/**
 * Mounts authenticated coworker entitlement, thread, and SSE chat relay routes under /api/orgs/:orgId/coworkers*.
 * Must be mounted after the global /api/* bearer authentication middleware.
 */
export function mountCoworkerChatRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: CoworkerChatRouteDeps,
): void {
  const { config, runtime, externalAgentChat, aiMeter, problem } = deps;
  const agentProvisioning = deps.agentProvisioning ?? NOOP_AGENT_PROVISIONING_PORT;
  const externalAgentEnabled = externalAgentChat !== NOOP_EXTERNAL_AGENT_CHAT_PORT;
  const agentProvisioningEnabled = agentProvisioning !== NOOP_AGENT_PROVISIONING_PORT;
  const turnSlots =
    deps.turnSlots ??
    new ConcurrencyLimiter({
      total: DEFAULT_CONCURRENT_TURNS_TOTAL,
      perKey: DEFAULT_CONCURRENT_TURNS_PER_MEMBER,
    });
  const provisionOrgLimiter =
    deps.provisionOrgLimiter ?? new RateLimiter({ perMinute: DEFAULT_PROVISION_PER_ORG_PER_MINUTE, maxKeys: 10_000 });
  const provisionAppLimiter =
    deps.provisionAppLimiter ?? new RateLimiter({ perMinute: DEFAULT_PROVISION_APP_PER_MINUTE, maxKeys: 1 });
  const attachmentUploadLimiter =
    deps.attachmentUploadLimiter ??
    new RateLimiter({ perMinute: DEFAULT_ATTACHMENT_UPLOADS_PER_MEMBER_PER_MINUTE, maxKeys: 10_000 });
  const attachmentExtractSlots =
    deps.attachmentExtractSlots ??
    new ConcurrencyLimiter({
      total: DEFAULT_CONCURRENT_ATTACHMENT_EXTRACTIONS_TOTAL,
      perKey: DEFAULT_CONCURRENT_ATTACHMENT_EXTRACTIONS_PER_MEMBER,
    });
  const tryProvisionRateLimit = (
    orgId: string,
    weight: 1 | 2,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number; message: string } => {
    for (let i = 0; i < weight; i += 1) {
      const orgDecision = provisionOrgLimiter.take(orgId);
      if (!orgDecision.allowed) {
        return {
          allowed: false,
          retryAfterSeconds: orgDecision.retryAfterSeconds,
          message: 'Quá nhiều yêu cầu bật/tắt đồng nghiệp AI, hãy thử lại sau',
        };
      }
      const appDecision = provisionAppLimiter.take('app');
      if (!appDecision.allowed) {
        return {
          allowed: false,
          retryAfterSeconds: appDecision.retryAfterSeconds,
          message: 'Hệ thống đang xử lý nhiều yêu cầu bật/tắt đồng nghiệp AI, hãy thử lại sau',
        };
      }
    }
    return { allowed: true };
  };
  const enforceProvisionRateLimit = (c: Context, orgId: string, weight: 1 | 2): void => {
    const decision = tryProvisionRateLimit(orgId, weight);
    if (!decision.allowed) {
      c.header('retry-after', String(decision.retryAfterSeconds));
      throw new DomainError('RATE_LIMITED', 429, decision.message);
    }
  };
  const encoder = new TextEncoder();
  const bgRefreshInFlight = new Map<string, number>();

  const scheduleBackgroundEventCacheRefresh = (params: {
    orgId: string;
    userId: string;
    actor: UserActor;
    thread: CoworkerThreadView;
    scope: ExternalAgentScope;
    cachedEventsAt: string | null;
  }) => {
    const now = Date.now();
    const cachedAtMs = params.cachedEventsAt ? Date.parse(params.cachedEventsAt) : Number.NaN;
    if (Number.isFinite(cachedAtMs) && now - cachedAtMs < EVENT_CACHE_BG_REFRESH_MIN_AGE_MS) {
      return;
    }
    const refreshKey = `${params.orgId}:${params.userId}:${params.thread.id}`;
    const existingStartedAt = bgRefreshInFlight.get(refreshKey);
    if (existingStartedAt !== undefined && now - existingStartedAt < EVENT_CACHE_BG_REFRESH_TIMEOUT_MS) {
      return;
    }
    if (bgRefreshInFlight.size >= EVENT_CACHE_BG_REFRESH_MAX_ENTRIES) {
      for (const [key, startedAt] of bgRefreshInFlight) {
        if (now - startedAt >= EVENT_CACHE_BG_REFRESH_TIMEOUT_MS || bgRefreshInFlight.size >= EVENT_CACHE_BG_REFRESH_MAX_ENTRIES) {
          bgRefreshInFlight.delete(key);
        }
        if (bgRefreshInFlight.size < EVENT_CACHE_BG_REFRESH_MAX_ENTRIES) break;
      }
    }
    bgRefreshInFlight.set(refreshKey, now);

    void (async () => {
      const bgAbort = new AbortController();
      const timer = setTimeout(() => bgAbort.abort(), EVENT_CACHE_BG_REFRESH_TIMEOUT_MS);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
      try {
        const page = await externalAgentChat.listEvents({
          agentId: params.thread.externalAgentId,
          sessionId: params.thread.externalSessionId,
          scope: params.scope,
          limit: COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT,
          signal: bgAbort.signal,
        });
        if (page.nextCursor === null) {
          const cacheable = toCacheableEvents(page.events, params.thread.externalSessionId);
          await runtime.execute(
            'kernel.coworker.thread.cache_events',
            {
              threadId: params.thread.id,
              mode: 'replace',
              events: cacheable,
              expectedCachedEventsAt: params.cachedEventsAt,
            },
            { actor: params.actor, orgId: params.orgId },
          );
        }
      } catch {
        // Non-fatal: cached events were already served and a later request can refresh cleanly.
      } finally {
        clearTimeout(timer);
        if (bgRefreshInFlight.get(refreshKey) === now) {
          bgRefreshInFlight.delete(refreshKey);
        }
      }
    })();
  };

  app.get('/api/orgs/:orgId/coworkers', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = requireParamOrgId(c);
      const actor = actorOf(user);
      const { entitlements } = await runtime.query<{ entitlements: CoworkerEntitlementView[] }>(
        'kernel.coworker.entitlement.list',
        {},
        { actor, orgId },
      );
      const mcpStatus = await runtime
        .query<CoworkerMcpStatusView>('kernel.coworker.mcp_status', {}, { actor, orgId })
        .catch((): CoworkerMcpStatusView => ({ connected: false, scope: 'member' }));
      return c.json({
        enabled: externalAgentEnabled,
        provisioningEnabled: agentProvisioningEnabled,
        coworkers: entitlements,
        mcpConnected: mcpStatus.connected,
        mcpStatusScope: mcpStatus.scope,
      });
    } catch (error) {
      return respondError(c, problem, error, 'GET /coworkers');
    }
  });

  app.put('/api/orgs/:orgId/coworkers/:key', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertAllowedBrowserOrigin(c, config);
      const orgId = requireParamOrgId(c);
      const coworkerKey = requireParamCoworkerKey(c);
      const rawBody: unknown = await c.req.json().catch(() => null);
      const parsed = zPutEntitlementBody.safeParse(rawBody);
      if (!parsed.success) {
        throw new DomainError('INVALID', 422, 'Thông tin quyền đồng nghiệp AI không hợp lệ');
      }
      const actor = actorOf(user);
      const canAutoProvision =
        agentProvisioningEnabled && gatewayRoleForCoworkerKey(coworkerKey) !== null;
      const hasManualIds =
        parsed.data.externalAgentId !== undefined ||
        parsed.data.externalGrantId !== undefined;

      // Cloud manual-enable gate (#12738 Slice 1D, Section 4.5): verify ADMIN_ROLES via manage_check FIRST so
      // non-admin members never observe org billing state, then resolve billing snapshot BEFORE DB write locks,
      // rate limits, or gateway calls for paid coworkers (finance, sales, marketing).
      let precheckedExisting: { entitlement: CoworkerEntitlementView | null; removalPending: boolean; billingDisabled: boolean } | null = null;
      if (parsed.data.status === 'active' && PAID_COWORKER_KEYS.has(coworkerKey) && deps.billingSnapshot) {
        precheckedExisting = await runtime.query<{
          entitlement: CoworkerEntitlementView | null;
          removalPending: boolean;
          billingDisabled: boolean;
        }>(
          'kernel.coworker.entitlement.manage_check',
          { coworkerKey },
          { actor, orgId },
        );
        const snap = await resolveCoworkerBillingSnapshot(deps.billingSnapshot, orgId);
        assertPaidCoworkerBillingEntitled(snap, coworkerKey, {
          alreadyActiveAndEntitled:
            precheckedExisting.entitlement?.status === 'active' &&
            precheckedExisting.entitlement?.billingEntitled === true,
        });
      }

      // Self-serve 1-click enable via the configured provisioning gateway (#7289).
      if (canAutoProvision && parsed.data.status === 'active' && !hasManualIds) {
        const {
          entitlement: existing,
          removalPending: existingRemovalPending,
          billingDisabled: existingBillingDisabled,
        } =
          precheckedExisting ??
          (await runtime.query<{
            entitlement: CoworkerEntitlementView | null;
            removalPending: boolean;
            billingDisabled: boolean;
          }>(
            'kernel.coworker.entitlement.manage_check',
            { coworkerKey },
            { actor, orgId },
          ));
        enforceProvisionRateLimit(c, orgId, 1);
        // Commit intent first so an interrupted/timed-out/pending POST never orphans an add-on agent:
        // when re-enabling a non-active row, clear old/possibly dead ids so a transient failure shows "preparing" (never "active" on a dead agent).
        const keepExistingIds = existing?.status === 'active';
        const pendingRow = await runtime.execute<CoworkerEntitlementView>(
          'kernel.coworker.entitlement.set',
          {
            coworkerKey,
            status: 'active',
            externalAgentId: keepExistingIds ? (existing.externalAgentId ?? null) : null,
            externalGrantId: keepExistingIds ? (existing.externalGrantId ?? null) : null,
            allowPendingProvision: true,
            removalPending: false,
          },
          { actor, orgId },
        );
        let provisioned: Awaited<ReturnType<AgentProvisioningPort['setEntitlement']>>;
        try {
          // Do not pass the client abort signal: once provisioning starts, we must record the created agent id even if the browser closes.
          provisioned = await agentProvisioning.setEntitlement({
            orgId,
            coworkerKey,
            status: 'active',
            displayName: COWORKER_ROSTER[coworkerKey],
          });
        } catch (error) {
          // Compensate ONLY on an explicit allowlist of definitive 4xx refusals where the gateway did not create an agent.
          // Everything else (2xx parse/missing-id errors, 502, 409 agent_pending, 5xx, network/timeout) is ambiguous: keep pendingRow so the sweep reconciles it.
          const isDefinitiveRefusal =
            error instanceof ExternalAgentHttpError &&
            (error.status === 400 ||
              error.status === 401 ||
              error.status === 402 ||
              error.status === 403 ||
              (error.status === 409 && DEFINITIVE_PROVISION_REFUSAL_CODES.has(error.errorCode ?? '')));
          if (!isDefinitiveRefusal) {
            logExternalAgentError({ route: 'PUT /coworkers/:key (provision)', orgId, coworkerKey }, error);
            // Re-read under lock: if a concurrent disable already turned this row disabled while our POST was in flight, mark removal_pending = true so any created agent is cleaned up by the sweep.
            const reconciled = await runtime
              .execute<CoworkerEntitlementView>(
                'kernel.coworker.entitlement.set',
                { coworkerKey, status: 'active', allowPendingProvision: true, markRemovalIfDisabled: true },
                { actor, orgId },
              )
              .catch(() => pendingRow);
            return c.json({ entitlement: reconciled });
          }
          await runtime
            .execute(
              'kernel.coworker.entitlement.set',
              {
                coworkerKey,
                status: existing?.status ?? 'disabled',
                externalAgentId: existing?.externalAgentId ?? null,
                externalGrantId: existing?.externalGrantId ?? null,
                ...(existing?.status === 'active' ? { allowPendingProvision: true } : {}),
                removalPending: existingRemovalPending,
                billingDisabled:
                  existing !== null
                    ? existingBillingDisabled
                    : Boolean(deps.billingSnapshot && PAID_COWORKER_KEYS.has(coworkerKey)),
                onlyIfStatus: 'active',
                expectedAgentId: pendingRow.externalAgentId,
                expectedUpdatedAt: pendingRow.updatedAt,
              },
              { actor, orgId },
            )
            .catch(() => {});
          throw error;
        }
        if (!provisioned.externalAgentId) {
          return c.json({ entitlement: pendingRow });
        }
        // Only preserve an existing grant_id when the gateway returned the exact same agent_id;
        // a newly provisioned agent_id without a grant_id must start with null so the sweep reconciles its real grant_id.
        const nextGrantId =
          provisioned.externalGrantId ??
          (existing?.externalAgentId === provisioned.externalAgentId ? existing.externalGrantId : null);
        try {
          const entitlement = await runtime.execute<CoworkerEntitlementView>(
            'kernel.coworker.entitlement.set',
            {
              coworkerKey,
              status: 'active',
              externalAgentId: provisioned.externalAgentId,
              externalGrantId: nextGrantId,
              externalGrantMode: 'company',
              allowPendingGrant: nextGrantId === null,
              removalPending: false,
              onlyIfStatus: 'active',
              expectedAgentId: pendingRow.externalAgentId,
              expectedUpdatedAt: pendingRow.updatedAt,
            },
            { actor, orgId },
          );
          return c.json({ entitlement });
        } catch {
          // Gateway already created the agent; keep pendingRow active so the background sweep reconciles it cleanly.
          return c.json({ entitlement: pendingRow });
        }
      }

      // Self-serve 1-click disable via the configured provisioning gateway (#7289).
      if (canAutoProvision && parsed.data.status === 'disabled' && !hasManualIds) {
        const { entitlement: existing } = await runtime.query<{ entitlement: CoworkerEntitlementView | null }>(
          'kernel.coworker.entitlement.manage_check',
          { coworkerKey },
          { actor, orgId },
        );
        // Commit disabled + removalPending first so chat ALWAYS stops immediately, even under rate limiting or gateway failure.
        const disabledRow = await runtime.execute<CoworkerEntitlementView>(
          'kernel.coworker.entitlement.set',
          {
            coworkerKey,
            status: 'disabled',
            externalAgentId: existing?.externalAgentId ?? null,
            externalGrantId: existing?.externalGrantId ?? null,
            removalPending: true,
          },
          { actor, orgId },
        );
        // If interactive rate limit is exhausted (disable costs 2 gateway calls: GET + DELETE), skip the gateway call now and let the background sweep complete removal.
        if (!tryProvisionRateLimit(orgId, 2).allowed) {
          return c.json({ entitlement: disabledRow });
        }
        let removedAgentId: string | null = existing?.externalAgentId ?? null;
        try {
          // Do not pass the client abort signal: complete the gateway DELETE and clear ids cleanly.
          const removed = await agentProvisioning.setEntitlement({
            orgId,
            coworkerKey,
            status: 'disabled',
            ...(existing?.externalAgentId ? { externalAgentId: existing.externalAgentId } : {}),
          });
          removedAgentId = removed.removedAgentId ?? existing?.externalAgentId ?? null;
        } catch (error) {
          logExternalAgentError({ route: 'PUT /coworkers/:key (deprovision)', orgId, coworkerKey }, error);
          // Leave every gateway failure to the background sweep; chat is already stopped and removalPending=true guarantees retry.
          return c.json({ entitlement: disabledRow });
        }
        const entitlement = await runtime.execute<CoworkerEntitlementView>(
          'kernel.coworker.entitlement.set',
          {
            coworkerKey,
            status: 'disabled',
            externalAgentId: null,
            externalGrantId: null,
            removalPending: false,
            onlyIfStatus: 'disabled',
            expectedAgentId: existing?.externalAgentId ?? null,
            deletedAgentId: removedAgentId,
          },
          { actor, orgId },
        );
        return c.json({ entitlement });
      }

      const entitlement = await runtime.execute<CoworkerEntitlementView>(
        'kernel.coworker.entitlement.set',
        {
          coworkerKey,
          status: parsed.data.status,
          ...(parsed.data.externalAgentId !== undefined ? { externalAgentId: parsed.data.externalAgentId } : {}),
          ...(parsed.data.externalGrantId !== undefined ? { externalGrantId: parsed.data.externalGrantId } : {}),
          ...(parsed.data.externalGrantMode !== undefined ? { externalGrantMode: parsed.data.externalGrantMode } : {}),
        },
        { actor, orgId },
      );
      return c.json({ entitlement });
    } catch (error) {
      return respondError(c, problem, error, 'PUT /coworkers/:key');
    }
  });

  app.get('/api/orgs/:orgId/coworkers/:key/threads', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      const orgId = requireParamOrgId(c);
      const coworkerKey = requireParamCoworkerKey(c);
      const includeArchived = c.req.query('includeArchived') === 'true';
      const limitRaw = c.req.query('limit');
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new DomainError('INVALID', 422, 'Giới hạn danh sách cuộc trò chuyện không hợp lệ');
      }
      const taskIdRaw = c.req.query('taskId');
      const proposalIdRaw = c.req.query('proposalId');
      const channelIdRaw = c.req.query('channelId');
      if (taskIdRaw && proposalIdRaw) {
        throw new DomainError('INVALID', 422, 'Chỉ có thể lọc theo một công việc hoặc một đề xuất');
      }
      const taskIdParsed = taskIdRaw !== undefined ? zId.safeParse(taskIdRaw) : null;
      const proposalIdParsed = proposalIdRaw !== undefined ? zId.safeParse(proposalIdRaw) : null;
      const channelIdParsed = channelIdRaw !== undefined ? zId.safeParse(channelIdRaw) : null;
      if (
        (taskIdParsed && !taskIdParsed.success) ||
        (proposalIdParsed && !proposalIdParsed.success) ||
        (channelIdParsed && !channelIdParsed.success)
      ) {
        throw new DomainError('INVALID', 422, 'Mã công việc, đề xuất hoặc kênh không hợp lệ');
      }
      const { threads } = await runtime.query<{ threads: CoworkerThreadView[] }>(
        'kernel.coworker.thread.list',
        {
          coworkerKey,
          includeArchived,
          ...(limit !== undefined ? { limit } : {}),
          ...(taskIdParsed?.success ? { taskId: taskIdParsed.data } : {}),
          ...(proposalIdParsed?.success ? { proposalId: proposalIdParsed.data } : {}),
          ...(channelIdParsed?.success ? { channelId: channelIdParsed.data } : {}),
        },
        { actor: actorOf(user), orgId },
      );
      return c.json({ threads });
    } catch (error) {
      return respondError(c, problem, error, 'GET /coworkers/:key/threads');
    }
  });

  app.post('/api/orgs/:orgId/coworkers/:key/threads', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      assertAllowedBrowserOrigin(c, config);
      const verified = resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
      const orgId = requireParamOrgId(c);
      const coworkerKey = requireParamCoworkerKey(c);
      const rawBody: unknown = await readOptionalJsonBody(c);
      const parsed = zCreateThreadBody.safeParse(rawBody);
      if (!parsed.success) {
        throw new DomainError('INVALID', 422, 'Thông tin tạo cuộc trò chuyện không hợp lệ');
      }
      const actor = actorOf(user);
      const taskId = parsed.data.taskId ?? undefined;
      const proposalId = parsed.data.proposalId ?? undefined;
      const channelId = parsed.data.channelId ?? undefined;
      const preflight = await runtime.query<CoworkerChatPreflightResult>(
        'kernel.coworker.chat.preflight',
        {
          coworkerKey,
          mode: 'create_thread',
          requireConfigured: externalAgentEnabled,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(channelId !== undefined ? { channelId } : {}),
        },
        { actor, orgId },
      );
      if (!externalAgentEnabled) {
        throw new ExternalAgentNotConfiguredError();
      }
      const entitlement = preflight.entitlement;
      if (!entitlement?.externalAgentId || !entitlement.externalGrantId) {
        throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này chưa được kích hoạt cho tổ chức');
      }
      const title = sanitizeCoworkerThreadTitle(parsed.data.title);
      let localeMetadata: Record<string, string> | undefined;
      try {
        const org = await runtime.query<{ countryCode?: string; localizationPack?: string; baseCurrency?: string }>(
          'kernel.org.get',
          {},
          { actor, orgId },
        );
        if (org?.countryCode && org?.localizationPack && org?.baseCurrency) {
          localeMetadata = {
            countryCode: org.countryCode,
            localizationPack: org.localizationPack,
            baseCurrency: org.baseCurrency,
          };
        }
      } catch {
        // Non-fatal: external agent can still inspect locale via MCP ludy_about.
      }
      const session = await externalAgentChat.createSession({
        agentId: entitlement.externalAgentId,
        scope: buildExternalAgentScope(
          { externalGrantId: entitlement.externalGrantId, externalGrantMode: entitlement.externalGrantMode },
          verified,
        ),
        ...(title !== null ? { title } : {}),
        ...(localeMetadata ? { metadata: localeMetadata } : {}),
        signal: c.req.raw.signal,
      });
      const thread = await runtime.execute<CoworkerThreadView>(
        'kernel.coworker.thread.create',
        {
          coworkerKey,
          externalAgentId: session.agentId,
          externalSessionId: session.sessionId,
          ...(title !== null ? { title } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...(proposalId !== undefined ? { proposalId } : {}),
          ...(channelId !== undefined ? { channelId } : {}),
        },
        { actor, orgId },
      );
      return c.json({ thread }, 201);
    } catch (error) {
      return respondError(c, problem, error, 'POST /coworkers/:key/threads');
    }
  });

  app.patch('/api/orgs/:orgId/coworkers/:key/threads/:threadId', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      if (user.extension) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      assertAllowedBrowserOrigin(c, config);
      const orgId = requireParamOrgId(c);
      const coworkerKey = requireParamCoworkerKey(c);
      const threadId = requireParamThreadId(c);
      const rawBody: unknown = await c.req.json().catch(() => null);
      const parsed = zUpdateThreadBody.safeParse(rawBody);
      if (!parsed.success) {
        throw new DomainError('INVALID', 422, 'Thông tin cập nhật cuộc trò chuyện không hợp lệ');
      }
      const thread = await runtime.execute<CoworkerThreadView>(
        'kernel.coworker.thread.update',
        {
          threadId,
          coworkerKey,
          ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
          ...(parsed.data.archived !== undefined ? { archived: parsed.data.archived } : {}),
          ...(parsed.data.pinned !== undefined ? { pinned: parsed.data.pinned } : {}),
          ...(parsed.data.taskId !== undefined ? { taskId: parsed.data.taskId } : {}),
          ...(parsed.data.proposalId !== undefined ? { proposalId: parsed.data.proposalId } : {}),
          ...(parsed.data.channelId !== undefined ? { channelId: parsed.data.channelId } : {}),
        },
        { actor: actorOf(user), orgId },
      );
      return c.json({ thread });
    } catch (error) {
      return respondError(c, problem, error, 'PATCH /coworkers/:key/threads/:threadId');
    }
  });

  app.post(
    '/api/orgs/:orgId/coworkers/:key/threads/:threadId/messages',
    bodyLimit({ maxSize: 64 * 1024 }),
    async (c) => {
      c.header('cache-control', 'no-store');
      try {
        const user = c.get('user');
        assertAllowedBrowserOrigin(c, config);
        const verified = resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
        const orgId = requireParamOrgId(c);
        const coworkerKey = requireParamCoworkerKey(c);
        const threadId = requireParamThreadId(c);
        const rawBody: unknown = await c.req.json().catch(() => null);
        const parsed = zSendMessageBody.safeParse(rawBody);
        if (!parsed.success) {
          throw new DomainError('INVALID', 422, 'Nội dung tin nhắn không hợp lệ');
        }

        const actor = actorOf(user);
        const preflight = await runtime.query<CoworkerChatPreflightResult>(
          'kernel.coworker.chat.preflight',
          {
            coworkerKey,
            threadId,
            mode: 'send_message',
            requireConfigured: externalAgentEnabled,
          },
          { actor, orgId },
        );
        if (!externalAgentEnabled) {
          throw new ExternalAgentNotConfiguredError();
        }
        const entitlement = preflight.entitlement;
        const thread = preflight.thread;
        if (!entitlement?.externalAgentId || !entitlement.externalGrantId || !thread) {
          throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này chưa được kích hoạt cho tổ chức');
        }
        if (!aiMeter) {
          throw new AiMeterMissingError('kernel.coworker_chat');
        }

        const uniqueAttachmentIds =
          parsed.data.attachmentIds && parsed.data.attachmentIds.length > 0
            ? [...new Set(parsed.data.attachmentIds)]
            : [];
        if (uniqueAttachmentIds.length > 0 && coworkerKey !== 'gm') {
          throw new DomainError('FORBIDDEN', 403, 'Chỉ trợ lý Vy mới hỗ trợ đính kèm tệp trong cuộc trò chuyện');
        }
        let messageText = parsed.data.text ?? '';
        let turnAttachments: CoworkerAttachmentForTurn[] = [];
        if (uniqueAttachmentIds.length > 0) {
          const resolved = await runtime.query<{ attachments: CoworkerAttachmentForTurn[] }>(
            'kernel.coworker.attachment.resolve_for_turn',
            { threadId, attachmentIds: uniqueAttachmentIds },
            { actor, orgId },
          );
          turnAttachments = resolved.attachments;
          messageText = buildFramedTurnMessage(parsed.data.text, turnAttachments);
        }

        const slotKey = `${orgId}:${user.userId}`;
        const releaseSlot = turnSlots.tryAcquire(slotKey);
        if (!releaseSlot) {
          c.header('retry-after', String(TURN_BUSY_RETRY_SECONDS));
          throw new DomainError('CHAT_TURN_BUSY', 429, 'Bạn đang có cuộc hội thoại đang chạy; hãy chờ hoàn tất hoặc dừng lại');
        }

        const turnAbort = new AbortController();
        const onClientAbort = () => turnAbort.abort(c.req.raw.signal.reason);
        if (c.req.raw.signal.aborted) {
          releaseSlot();
          turnAbort.abort(c.req.raw.signal.reason);
          return c.body(null, 400);
        }
        c.req.raw.signal.addEventListener('abort', onClientAbort, { once: true });

        const guardedMeter = guardAiMeter(aiMeter(actor), {
          isStopped: async () => {
            const check = await runtime.query<{ stopped: boolean }>(
              'kernel.coworker.kill_switch.check',
              { agentTargets: [...preflight.killSwitchTargets] },
              { actor, orgId },
            );
            return check.stopped;
          },
          stoppedError: () =>
            new DomainError('KILL_SWITCH_ON', 403, 'Tính năng đồng nghiệp AI đang tạm dừng theo công tắc khẩn cấp'),
          checkStoppedAfterAdmit: true,
        });

        let meterAdmitted = false;
        let meterRecorded = false;
        const trackedMeter: AiMeter = {
          admit: async (call) => {
            meterAdmitted = true;
            return guardedMeter.admit(call);
          },
          record: async (call, usage, reservationId) => {
            meterRecorded = true;
            return guardedMeter.record(call, usage, reservationId);
          },
          ...(guardedMeter.release
            ? { release: (call, reservationId) => guardedMeter.release!(call, reservationId) }
            : {}),
        };

        const cleanup = () => {
          c.req.raw.signal.removeEventListener('abort', onClientAbort);
          releaseSlot();
        };

        const idempotencyKey = parsed.data.idempotencyKey ?? randomUUID();
        const turnStartedAt = new Date().toISOString();
        const cleanUserTextForCache =
          turnAttachments.length > 0
            ? stripAttachmentBodiesForCache(messageText)
            : stripSseStealthControls(parsed.data.text ?? '');

        try {
          // First-party Vy (`gm` provisioned in company grant mode) automatically grounds each turn in a
          // compact, caller-RLS-scoped live org snapshot without requiring third-party MCP setup (#13553).
          // Manually configured member-mode external agents do not receive automatic org data injection.
          const isFirstPartyVy = coworkerKey === 'gm' && entitlement.externalGrantMode === 'company';
          const firstPartyOrgContext = isFirstPartyVy
            ? await buildFirstPartyVyOrgContext({ runtime, actor, orgId }).catch(() => null)
            : null;

          // The images themselves, only where the operator turned vision on; the plain text is kept for a gateway that refuses them.
          const images = externalAgentChat.visionEnabled === true ? await loadTurnImages(deps.store, orgId, turnAttachments) : [];
          const textWithImages =
            images.length > 0
              ? buildFramedTurnMessage(parsed.data.text, turnAttachments, images.map((image) => image.attachmentId))
              : messageText;
          const outboundText = appendFirstPartyOrgContext(textWithImages, firstPartyOrgContext);
          const outboundTextWithoutImages = appendFirstPartyOrgContext(messageText, firstPartyOrgContext);

          const iterator = externalAgentChat
            .sendMessage({
              agentId: thread.externalAgentId,
              sessionId: thread.externalSessionId,
              scope: buildExternalAgentScope(
                { externalGrantId: entitlement.externalGrantId, externalGrantMode: entitlement.externalGrantMode },
                verified,
              ),
              ...(images.length > 0
                ? {
                    text: outboundText,
                    textWithoutImages: outboundTextWithoutImages,
                    attachments: images,
                  }
                : { text: outboundText }),
              idempotencyKey,
              signal: turnAbort.signal,
            })[Symbol.asyncIterator]();

          const first = await withAiScope({ orgId, meter: trackedMeter }, () => iterator.next());
          let observedUsage: { inputTokens: number; outputTokens: number } | null = null;
          let observedMessageId: string | null = null;
          const streamedMessages: CoworkerCachedEvent[] = [];
          const turnToolLabels = new Map<string, string>();
          let turnToolResults = 0;
          let accumulatedAssistantText = '';
          let accumulatedAssistantMessageId: string | undefined;
          let hadStreamError = false;
          const upsertStreamedMessage = (msg: Extract<CoworkerCachedEvent, { type: 'agent.message' }>) => {
            const existingIdx = streamedMessages.findIndex(
              (ev) => ev.type === 'agent.message' && ev.messageId === msg.messageId,
            );
            if (existingIdx >= 0) {
              streamedMessages[existingIdx] = msg;
            } else {
              streamedMessages.push(msg);
            }
          };
          const recordSanitizedEvent = (sanitized: ExternalAgentStreamEvent) => {
            if (sanitized.type === 'agent.message_delta') {
              accumulatedAssistantText += sanitized.delta;
              accumulatedAssistantMessageId ??= sanitized.messageId;
            } else if (sanitized.type === 'agent.message_snapshot') {
              accumulatedAssistantText = sanitized.text;
              accumulatedAssistantMessageId = sanitized.messageId ?? accumulatedAssistantMessageId;
            } else if (sanitized.type === 'agent.message') {
              upsertStreamedMessage(sanitized);
              if (sanitized.role !== 'user') {
                accumulatedAssistantText = '';
                accumulatedAssistantMessageId = undefined;
              }
            } else if (sanitized.type === 'agent.tool_call') {
              if (turnToolLabels.size < COWORKER_THREAD_CACHED_TOOL_RESULTS_MAX_COUNT) {
                turnToolLabels.set(sanitized.toolCallId, sanitized.tool);
              }
            } else if (sanitized.type === 'agent.tool_result') {
              turnToolResults += 1;
              if (turnToolResults <= COWORKER_THREAD_CACHED_TOOL_RESULTS_MAX_COUNT) {
                const tool = sanitized.tool ?? turnToolLabels.get(sanitized.toolCallId);
                streamedMessages.push({ ...sanitized, ...(tool !== undefined ? { tool } : {}) });
              }
            } else if (sanitized.type === 'session.error') {
              hadStreamError = true;
            } else if (sanitized.type === 'session.status_idle' && accumulatedAssistantText.length > 0) {
              const fallbackId =
                accumulatedAssistantMessageId ??
                sanitized.eventId ??
                sanitized.runId ??
                `msg-${idempotencyKey}`.slice(0, COWORKER_EXTERNAL_ID_MAX_LEN);
              upsertStreamedMessage({
                type: 'agent.message',
                sessionId: thread.externalSessionId,
                messageId: fallbackId,
                role: 'assistant',
                text: accumulatedAssistantText,
                createdAt: new Date().toISOString(),
                ...(sanitized.runId !== undefined ? { runId: sanitized.runId } : {}),
              });
              accumulatedAssistantText = '';
              accumulatedAssistantMessageId = undefined;
            }
          };
          const trackUsage = (event: ExternalAgentStreamEvent) => {
            if (event.type === 'agent.message' && event.messageId) {
              observedMessageId = event.messageId;
            }
            if ((event.type === 'agent.message' || event.type === 'session.status_idle') && event.usage) {
              observedUsage = {
                inputTokens: event.usage.inputTokens ?? 0,
                outputTokens: event.usage.outputTokens ?? 0,
              };
            }
          };
          if (!first.done) trackUsage(first.value);

          // Link attachments as soon as the gateway accepts the turn (first event received), so interrupted
          // or aborted streams do not leave already-sent files stuck in the 10-pending thread cap.
          if (uniqueAttachmentIds.length > 0) {
            await runtime
              .execute(
                'kernel.coworker.attachment.link',
                {
                  threadId: thread.id,
                  attachmentIds: uniqueAttachmentIds,
                  messageId: observedMessageId ?? idempotencyKey,
                },
                { actor, orgId },
              )
              .catch(() => {});
          }

          let firstPending = first.done ? null : first.value;
          let streamFinished = first.done;

          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              try {
                if (firstPending !== null) {
                  const sanitizedFirst = sanitizeStreamEvent(firstPending, thread.externalSessionId);
                  recordSanitizedEvent(sanitizedFirst);
                  controller.enqueue(encodeSseFrame(encoder, sanitizedFirst));
                  firstPending = null;
                }
                while (!streamFinished) {
                  const step = await withAiScope({ orgId, meter: trackedMeter }, () => iterator.next());
                  if (step.done) {
                    streamFinished = true;
                    break;
                  }
                  trackUsage(step.value);
                  const sanitizedStep = sanitizeStreamEvent(step.value, thread.externalSessionId);
                  recordSanitizedEvent(sanitizedStep);
                  controller.enqueue(encodeSseFrame(encoder, sanitizedStep));
                }
                if (!meterAdmitted && !meterRecorded && observedUsage) {
                  const call = {
                    feature: 'kernel.coworker_chat' as const,
                    module: 'kernel',
                    orgId,
                    agentId: null,
                    memberRunId: null,
                  };
                  const reservationId = await trackedMeter.admit(call);
                  await trackedMeter.record(call, observedUsage, typeof reservationId === 'string' ? reservationId : undefined);
                }
                if (!hadStreamError && !turnAbort.signal.aborted && streamedMessages.length > 0) {
                  const gatewayEchoedUser = streamedMessages.some(
                    (ev) => ev.type === 'agent.message' && ev.role === 'user',
                  );
                  const rawEventsToAppend: ExternalAgentStreamEvent[] =
                    !gatewayEchoedUser && cleanUserTextForCache.trim().length > 0
                      ? [
                          {
                            type: 'agent.message',
                            sessionId: thread.externalSessionId,
                            messageId: `user-${idempotencyKey}`.slice(0, COWORKER_EXTERNAL_ID_MAX_LEN),
                            role: 'user',
                            text: cleanUserTextForCache,
                            createdAt: turnStartedAt,
                          },
                          ...streamedMessages,
                        ]
                      : streamedMessages;
                  const eventsToAppend = toCacheableEvents(rawEventsToAppend, thread.externalSessionId);
                  await runtime
                    .execute(
                      'kernel.coworker.thread.cache_events',
                      {
                        threadId: thread.id,
                        mode: 'append',
                        events: eventsToAppend,
                        requireInitialized: true,
                      },
                      { actor, orgId },
                    )
                    .catch(() => {});
                } else if (hadStreamError || turnAbort.signal.aborted) {
                  await runtime
                    .execute(
                      'kernel.coworker.thread.cache_events',
                      { threadId: thread.id, mode: 'invalidate' },
                      { actor, orgId },
                    )
                    .catch(() => {});
                }
                await runtime
                  .execute('kernel.coworker.thread.update', { threadId: thread.id, touch: true }, { actor, orgId })
                  .catch(() => {});
                controller.close();
              } catch (streamError: unknown) {
                // Invalidate event cache ONLY when the SSE stream throws mid-turn so the next load resyncs cleanly.
                await runtime
                  .execute(
                    'kernel.coworker.thread.cache_events',
                    { threadId: thread.id, mode: 'invalidate' },
                    { actor, orgId },
                  )
                  .catch(() => {});
                if (!turnAbort.signal.aborted) {
                  logExternalAgentError(
                    { route: 'POST /coworkers/:key/threads/:threadId/messages (stream)', orgId, coworkerKey },
                    streamError,
                  );
                  const mapped = coworkerChatError(streamError);
                  const errCode =
                    mapped.domainError instanceof DomainError
                      ? mapped.domainError.code
                      : 'EXTERNAL_AGENT_STREAM_ERROR';
                  const errMessage =
                    mapped.domainError instanceof DomainError
                      ? mapped.domainError.message
                      : 'Luồng phản hồi từ đồng nghiệp AI bị gián đoạn';
                  const errorEvent: ExternalAgentStreamEvent = {
                    type: 'session.error',
                    sessionId: thread.externalSessionId,
                    code: errCode,
                    message: plainLine(errMessage, 500),
                  };
                  try {
                    controller.enqueue(encodeSseFrame(encoder, sanitizeStreamEvent(errorEvent, thread.externalSessionId)));
                  } catch {
                    // Stream already closed by client.
                  }
                }
                try {
                  controller.close();
                } catch {
                  // Stream already closed.
                }
              } finally {
                cleanup();
              }
            },
            async cancel() {
              turnAbort.abort();
              await iterator.return?.().catch(() => {});
              cleanup();
            },
          });

          return new Response(body, { status: 200, headers: SSE_HEADERS });
        } catch (error: unknown) {
          turnAbort.abort();
          cleanup();
          throw error;
        }
      } catch (error) {
        return respondError(c, problem, error, 'POST /coworkers/:key/threads/:threadId/messages');
      }
    },
  );

  app.get('/api/orgs/:orgId/coworkers/:key/threads/:threadId/events', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      const verified = resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
      const orgId = requireParamOrgId(c);
      const coworkerKey = requireParamCoworkerKey(c);
      const threadId = requireParamThreadId(c);
      const cursor = c.req.query('cursor')?.trim();
      if (cursor !== undefined && (cursor === '' || cursor.length > 256 || hasAsciiControlChars(cursor))) {
        throw new DomainError('INVALID', 422, 'Con trỏ sự kiện không hợp lệ');
      }
      const limitRaw = c.req.query('limit');
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
        throw new DomainError('INVALID', 422, 'Giới hạn sự kiện không hợp lệ');
      }
      const actor = actorOf(user);
      const preflight = await runtime.query<CoworkerChatPreflightResult>(
        'kernel.coworker.chat.preflight',
        {
          coworkerKey,
          threadId,
          mode: 'list_events',
          requireConfigured: externalAgentEnabled,
        },
        { actor, orgId },
      );
      if (!externalAgentEnabled) {
        throw new ExternalAgentNotConfiguredError();
      }
      const entitlement = preflight.entitlement;
      const thread = preflight.thread;
      if (!entitlement?.externalGrantId || !thread) {
        throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này chưa được kích hoạt cho tổ chức');
      }
      const fresh = c.req.query('fresh') === '1';
      const scope = buildExternalAgentScope(
        { externalGrantId: entitlement.externalGrantId, externalGrantMode: entitlement.externalGrantMode },
        verified,
      );
      const cachedEvents = preflight.cachedEvents ?? [];
      if (cursor === undefined && !fresh && cachedEvents.length > 0) {
        const sanitizedCached = cachedEvents.map((event) =>
          sanitizeStreamEvent(event as ExternalAgentStreamEvent, thread.externalSessionId),
        );
        const limitedEvents =
          limit !== undefined ? lastEventsWithTools(sanitizedCached, limit) : sanitizedCached;
        scheduleBackgroundEventCacheRefresh({
          orgId,
          userId: user.userId,
          actor,
          thread,
          scope,
          cachedEventsAt: preflight.cachedEventsAt ?? null,
        });
        return c.json({
          events: limitedEvents,
          nextCursor: null,
          cached: true,
        });
      }

      const page = await externalAgentChat.listEvents({
        agentId: thread.externalAgentId,
        sessionId: thread.externalSessionId,
        scope,
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        signal: c.req.raw.signal,
      });
      const sanitized = page.events.map((event) => sanitizeStreamEvent(event, thread.externalSessionId));
      const canReplaceCache =
        cursor === undefined &&
        (limit === undefined || limit >= COWORKER_THREAD_CACHED_EVENTS_MAX_COUNT) &&
        page.nextCursor === null;
      if (canReplaceCache) {
        const cacheable = toCacheableEvents(sanitized, thread.externalSessionId);
        await runtime
          .execute(
            'kernel.coworker.thread.cache_events',
            {
              threadId: thread.id,
              mode: 'replace',
              events: cacheable,
              expectedCachedEventsAt: preflight.cachedEventsAt ?? null,
            },
            { actor, orgId },
          )
          .catch(() => {});
      }
      return c.json({
        events: sanitized,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      return respondError(c, problem, error, 'GET /coworkers/:key/threads/:threadId/events');
    }
  });

  app.post(
    '/api/orgs/:orgId/coworkers/:key/threads/:threadId/interrupt',
    bodyLimit({ maxSize: 4 * 1024 }),
    async (c) => {
      c.header('cache-control', 'no-store');
      try {
        const user = c.get('user');
        assertAllowedBrowserOrigin(c, config);
        const verified = resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
        const orgId = requireParamOrgId(c);
        const coworkerKey = requireParamCoworkerKey(c);
        const threadId = requireParamThreadId(c);
        const rawBody: unknown = await readOptionalJsonBody(c);
        const parsed = zInterruptBody.safeParse(rawBody);
        if (!parsed.success) {
          throw new DomainError('INVALID', 422, 'Thông tin dừng phiên không hợp lệ');
        }
        const actor = actorOf(user);
        const preflight = await runtime.query<CoworkerChatPreflightResult>(
          'kernel.coworker.chat.preflight',
          {
            coworkerKey,
            threadId,
            mode: 'interrupt',
            requireConfigured: externalAgentEnabled,
          },
          { actor, orgId },
        );
        if (!externalAgentEnabled) {
          throw new ExternalAgentNotConfiguredError();
        }
        const entitlement = preflight.entitlement;
        const thread = preflight.thread;
        if (!entitlement?.externalGrantId || !thread) {
          throw new DomainError('COWORKER_NOT_ACTIVE', 403, 'Đồng nghiệp AI này chưa được kích hoạt cho tổ chức');
        }
        const result = await externalAgentChat.interruptRun({
          agentId: thread.externalAgentId,
          sessionId: thread.externalSessionId,
          scope: buildExternalAgentScope(
            { externalGrantId: entitlement.externalGrantId, externalGrantMode: entitlement.externalGrantMode },
            verified,
          ),
          ...(parsed.data.runId !== undefined ? { runId: parsed.data.runId } : {}),
          signal: c.req.raw.signal,
        });
        if (result.interrupted) {
          await runtime
            .execute(
              'kernel.coworker.thread.cache_events',
              { threadId: thread.id, mode: 'invalidate' },
              { actor, orgId },
            )
            .catch(() => {});
        }
        return c.json(result);
      } catch (error) {
        return respondError(c, problem, error, 'POST /coworkers/:key/threads/:threadId/interrupt');
      }
    },
  );

  // Vy chat attachment routes (#13114, docs/plan/vy-chat-attachments.md):
  // Mounted after global /api/* bearer authentication middleware; restricted to coworkerKey === 'gm' (Vy).
  app.post(
    '/api/orgs/:orgId/coworkers/:key/threads/:threadId/attachments',
    bodyLimit({ maxSize: ATTACHMENT_UPLOAD_MAX_BODY_BYTES }),
    async (c) => {
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      try {
        const user = c.get('user');
        assertAllowedBrowserOrigin(c, config);
        resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
        const orgId = requireParamOrgId(c);
        const coworkerKey = requireVyAttachmentCoworkerKey(c);
        const threadId = requireParamThreadId(c);
        const actor = actorOf(user);

        await runtime.query<CoworkerChatPreflightResult>(
          'kernel.coworker.chat.preflight',
          {
            coworkerKey,
            threadId,
            mode: 'send_message',
            requireConfigured: externalAgentEnabled,
          },
          { actor, orgId },
        );

        const rateKey = `${orgId}:${user.userId}`;
        const rateDecision = attachmentUploadLimiter.take(rateKey);
        if (!rateDecision.allowed) {
          c.header('retry-after', String(rateDecision.retryAfterSeconds));
          throw new DomainError('RATE_LIMITED', 429, 'Bạn tải lên tệp đính kèm quá nhanh, hãy thử lại sau');
        }

        const releaseExtractSlot = attachmentExtractSlots.tryAcquire(rateKey);
        if (!releaseExtractSlot) {
          c.header('retry-after', String(TURN_BUSY_RETRY_SECONDS));
          throw new DomainError('RATE_LIMITED', 429, 'Đang xử lý tệp đính kèm khác của bạn, hãy chờ trong giây lát');
        }

        let bytes: Uint8Array | null = null;
        try {
          if (!deps.store) {
            throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
          }
          let form: FormData;
          try {
            form = await c.req.raw.formData();
          } catch {
            throw new DomainError('INVALID', 400, 'Yêu cầu tải lên phải là multipart/form-data hợp lệ');
          }
          const entry = form.get('file');
          if (!(entry instanceof File)) {
            throw new DomainError('ATTACHMENT_FILE_MISSING', 400, 'Chưa chọn tệp đính kèm');
          }
          if (entry.size === 0) {
            throw new DomainError('ATTACHMENT_INVALID', 422, 'Tệp đính kèm rỗng');
          }
          if (entry.size > ATTACHMENT_UPLOAD_MAX_BODY_BYTES) {
            throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp vượt quá giới hạn kích thước cho phép');
          }

          bytes = new Uint8Array(await entry.arrayBuffer());
          const validated = validateCoworkerAttachmentUpload({
            filename: entry.name || '',
            declaredMime: entry.type || '',
            bytes,
          });
          const sha256 = sha256Hex(bytes);
          const extractClient = deps.extract ?? getRuntimeExtractClient(runtime);
          const storageKey = coworkerAttachmentKey(orgId, sha256);

          if (extractClient) {
            // Single-process / direct-extract path: extract in sandbox BEFORE admitting quota or writing to
            // BlobStore so corrupt/encrypted files or extractor outages never leave orphaned blobs behind.
            const text = await extractCoworkerAttachment(extractClient, validated, bytes);
            const admitted = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
              'kernel.file.upload.admit',
              { sizeBytes: bytes.byteLength },
              { actor, orgId },
            );
            const generation = await putFile(deps.store, storageKey, bytes, validated.contentType, sha256);
            const extracted = await withVisionCopy(
              { enabled: externalAgentChat.visionEnabled === true, extract: extractClient, store: deps.store, orgId },
              validated,
              bytes,
              text,
            );
            const attachment = await runtime.execute<CoworkerAttachmentView>(
              'kernel.coworker.attachment.create',
              {
                threadId,
                storageKey,
                generation,
                sha256,
                filename: validated.filename,
                contentType: validated.contentType,
                sizeBytes: bytes.byteLength,
                extractionKind: extracted.extractionKind,
                extractionStatus: extracted.extractionStatus,
                extractedText: extracted.extractedText,
                extractedMeta: extracted.extractedMeta,
                ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
              },
              { actor, orgId },
            );
            return c.json({ attachment }, 201);
          }

          // Split API/worker topology (EXTRACT_URL is null on the API container, set only on the worker):
          // store verified bytes, create a pending row (emitting kernel.coworker.attachment.extract_queued),
          // and poll briefly for fast completion before returning 202 Accepted if still extracting.
          const admitted = await runtime.execute<{ counted: boolean; storageReservationId?: string }>(
            'kernel.file.upload.admit',
            { sizeBytes: bytes.byteLength },
            { actor, orgId },
          );
          const generation = await putFile(deps.store, storageKey, bytes, validated.contentType, sha256);
          let attachment = await runtime.execute<CoworkerAttachmentView>(
            'kernel.coworker.attachment.create',
            {
              threadId,
              storageKey,
              generation,
              sha256,
              filename: validated.filename,
              contentType: validated.contentType,
              sizeBytes: bytes.byteLength,
              extractionKind: validated.extractKind,
              extractionStatus: 'pending',
              extractedText: null,
              extractedMeta: {},
              ...(admitted?.storageReservationId ? { storageReservationId: admitted.storageReservationId } : {}),
            },
            { actor, orgId },
          );
          const pollDeadline = Date.now() + 1_500;
          while (attachment.extractionStatus === 'pending' && Date.now() < pollDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            attachment = await runtime.query<CoworkerAttachmentView>(
              'kernel.coworker.attachment.get',
              { threadId, attachmentId: attachment.id },
              { actor, orgId },
            );
          }
          if (attachment.extractionStatus === 'failed') {
            await runtime
              .execute(
                'kernel.coworker.attachment.delete',
                { threadId, attachmentId: attachment.id },
                { actor, orgId },
              )
              .catch(() => {});
            throw new DomainError(
              'ATTACHMENT_INVALID',
              422,
              'Tệp đính kèm bị hỏng, có mật khẩu bảo vệ hoặc vượt giới hạn xử lý',
            );
          }
          return c.json({ attachment }, attachment.extractionStatus === 'pending' ? 202 : 201);
        } finally {
          bytes?.fill(0);
          releaseExtractSlot();
        }
      } catch (error) {
        return respondError(c, problem, error, 'POST /coworkers/:key/threads/:threadId/attachments');
      }
    },
  );

  app.get('/api/orgs/:orgId/coworkers/:key/threads/:threadId/attachments', async (c) => {
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    try {
      const user = c.get('user');
      resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
      const orgId = requireParamOrgId(c);
      requireVyAttachmentCoworkerKey(c);
      const threadId = requireParamThreadId(c);
      const actor = actorOf(user);
      const { attachments } = await runtime.query<{ attachments: CoworkerAttachmentView[] }>(
        'kernel.coworker.attachment.list',
        { threadId },
        { actor, orgId },
      );
      return c.json({ attachments });
    } catch (error) {
      return respondError(c, problem, error, 'GET /coworkers/:key/threads/:threadId/attachments');
    }
  });

  app.delete('/api/orgs/:orgId/coworkers/:key/threads/:threadId/attachments/:attachmentId', async (c) => {
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    try {
      const user = c.get('user');
      assertAllowedBrowserOrigin(c, config);
      resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
      const orgId = requireParamOrgId(c);
      requireVyAttachmentCoworkerKey(c);
      const threadId = requireParamThreadId(c);
      const attachmentId = requireParamAttachmentId(c);
      const actor = actorOf(user);
      await runtime.execute(
        'kernel.coworker.attachment.delete',
        { threadId, attachmentId },
        { actor, orgId },
      );
      return c.body(null, 204);
    } catch (error) {
      return respondError(c, problem, error, 'DELETE /coworkers/:key/threads/:threadId/attachments/:attachmentId');
    }
  });

  app.post(
    '/api/orgs/:orgId/coworkers/:key/threads/:threadId/attachments/:attachmentId/dispatch',
    bodyLimit({ maxSize: 16 * 1024 }),
    async (c) => {
      c.header('cache-control', 'no-store');
      c.header('x-content-type-options', 'nosniff');
      try {
        const user = c.get('user');
        assertAllowedBrowserOrigin(c, config);
        resolveVerifiedMemberSubject(user, config.AUTH_ISSUER);
        const orgId = requireParamOrgId(c);
        requireVyAttachmentCoworkerKey(c);
        const threadId = requireParamThreadId(c);
        const attachmentId = requireParamAttachmentId(c);
        const rawBody: unknown = await c.req.json().catch(() => null);
        const parsed = zDispatchAttachmentBody.safeParse(rawBody);
        if (!parsed.success) {
          throw new DomainError('INVALID', 422, 'Thông tin chuyển tệp sang quy trình không hợp lệ');
        }
        const actor = actorOf(user);
        const attachment = await runtime.query<CoworkerAttachmentForDispatch>(
          'kernel.coworker.attachment.get_for_dispatch',
          { threadId, attachmentId },
          { actor, orgId },
        );
        const target = parsed.data.target;
        const targetParams = parsed.data.targetParams ?? {};
        assertWorkflowMimeAllowed(target, attachment.contentType);

        const targetModule = moduleForWorkflowTarget(target);
        if (deps.requireAppOn) {
          const enabled = await deps.requireAppOn(orgId, targetModule);
          if (!enabled) {
            throw new DomainError('NOT_FOUND', 404, 'Ứng dụng đích chưa được bật cho tổ chức này');
          }
        }
        if (!deps.store) {
          throw new DomainError('STORAGE_UNAVAILABLE', 503, 'Kho lưu trữ tệp chưa sẵn sàng');
        }

        const rateKey = `${orgId}:${user.userId}`;
        const rateDecision = attachmentUploadLimiter.take(rateKey);
        if (!rateDecision.allowed) {
          c.header('retry-after', String(rateDecision.retryAfterSeconds));
          throw new DomainError('RATE_LIMITED', 429, 'Bạn thực hiện quá nhiều thao tác tệp đính kèm, hãy thử lại sau');
        }
        const releaseDispatchSlot = attachmentExtractSlots.tryAcquire(rateKey);
        if (!releaseDispatchSlot) {
          c.header('retry-after', String(TURN_BUSY_RETRY_SECONDS));
          throw new DomainError('RATE_LIMITED', 429, 'Đang xử lý tệp đính kèm khác của bạn, hãy chờ trong giây lát');
        }

        let bytes: Uint8Array | null = null;
        try {
          bytes = await readVerified(
            deps.store,
            {
              key: attachment.storageKey,
              generation: attachment.generation,
              sha256: attachment.sha256,
            },
            attachment.sizeBytes,
          );
          if (target === 'finance_inbox') {
            if (!deps.ingestFile) {
              throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Chức năng nạp tệp vào Tài chính chưa sẵn sàng');
            }
            const ingested = await deps.ingestFile(
              user,
              orgId,
              attachment.filename,
              bytes,
              attachment.sha256,
              'document',
              targetParams.legalEntityId,
            );
            return c.json({ target, result: ingested }, 201);
          }

          if (target === 'esign_draft') {
            if (!deps.ingestFile) {
              throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Chức năng nạp tệp vào Ký điện tử chưa sẵn sàng');
            }
            if (attachment.contentType === 'application/pdf') {
              const ingested = await deps.ingestFile(
                user,
                orgId,
                attachment.filename,
                bytes,
                attachment.sha256,
                'sign_document',
              );
              return c.json({ target, result: ingested }, 201);
            }
            await runtime.query('sign.docx_convert.authorize', {}, { actor, orgId });
            const extractClient = deps.extract ?? getRuntimeExtractClient(runtime);
            if (!extractClient) {
              // Split API/worker topology (EXTRACT_URL is null on api): relay through worker sign.docx_convert job.
              const jobId = randomUUID();
              const inputStorageKey = signDocxBlobKey(orgId, attachment.sha256);
              await runtime.execute(
                'kernel.file.upload.admit',
                { sizeBytes: bytes.byteLength },
                { actor, orgId },
              );
              await deps.store.put(inputStorageKey, bytes, attachment.contentType);
              await runtime.execute(
                'sign.docx_convert.request',
                { jobId, sha256: attachment.sha256, sizeBytes: bytes.byteLength },
                { actor, orgId },
              );
              return c.json({ target, result: { status: 'pending', jobId } }, 202);
            }
            let converted: Awaited<ReturnType<ExtractClient['extract']>>;
            try {
              converted = await extractClient.extract('docx_to_pdf', bytes);
            } catch (error) {
              if (error instanceof ExtractServiceError) {
                throw new DomainError('EXTRACT_UNAVAILABLE', 503, 'Dịch vụ chuyển đổi Word sang PDF tạm thời không phản hồi');
              }
              throw error;
            }
            if (!converted.ok || converted.kind !== 'docx_to_pdf') {
              throw new DomainError('ATTACHMENT_INVALID', 422, 'Không chuyển được tệp Word sang PDF để tạo bản nháp ký');
            }
            const pdfBytes = Buffer.from(converted.pdfBase64, 'base64');
            try {
              const pdfSha = sha256Hex(pdfBytes);
              const pdfName = attachment.filename.replace(/\.docx$/i, '.pdf');
              const ingested = await deps.ingestFile(user, orgId, pdfName, pdfBytes, pdfSha, 'sign_document');
              return c.json({ target, result: ingested }, 201);
            } finally {
              pdfBytes.fill(0);
            }
          }

          if (target === 'crm_dossier') {
            if (!targetParams.partyId && !targetParams.dealId) {
              throw new DomainError('INVALID', 422, 'Cần chọn công ty (partyId) hoặc cơ hội (dealId) cho hồ sơ CRM');
            }
            const dossier = await analyzeCompanyDossier({
              runtime,
              orgId,
              actor,
              partyId: targetParams.partyId,
              dealId: targetParams.dealId,
              filename: attachment.filename,
              mimeType: attachment.contentType as
                | 'application/pdf'
                | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              bytes,
              locale: 'vi',
              requestExternalResearch: false,
              extract: deps.extract,
              taxLookupAdapter: getPartyTaxLookupAdapter(runtime),
              defaultTaxLookupLimiter: getSharedTaxLookupLimiter(runtime),
              websiteProbe: getSharedWebsiteProbe(runtime),
            });
            return c.json({ target, result: { dossier } }, 201);
          }

          // target === 'hr_cv'
          if (bytes.byteLength > HR_CV_MAX_BYTES) {
            throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp CV vượt quá giới hạn 10 MB của phân hệ Tuyển dụng');
          }
          await runtime.query(
            'hr.recruiting.cv_extract.authorize',
            {
              ...(targetParams.legalEntityId ? { legalEntityId: targetParams.legalEntityId } : {}),
              ...(targetParams.openingId ? { openingId: targetParams.openingId } : {}),
            },
            { actor, orgId },
          );
          const jobId = randomUUID();
          const kind = attachment.contentType === 'application/pdf' ? 'pdf_text' : 'docx_text';
          const stagingKey = hrCvBlobKey(orgId, attachment.sha256);
          await runtime.execute(
            'kernel.file.upload.admit',
            { sizeBytes: bytes.byteLength },
            { actor, orgId },
          );
          await deps.store.put(stagingKey, bytes, attachment.contentType);
          await runtime.execute(
            'hr.recruiting.cv_extract.request',
            {
              jobId,
              kind,
              ...(targetParams.legalEntityId ? { legalEntityId: targetParams.legalEntityId } : {}),
              ...(targetParams.openingId ? { openingId: targetParams.openingId } : {}),
              sizeBytes: bytes.byteLength,
              sha256: attachment.sha256,
              useAi: false,
            },
            { actor, orgId },
          );
          return c.json({ target, result: { status: 'pending', jobId } }, 202);
        } finally {
          bytes?.fill(0);
          releaseDispatchSlot();
        }
      } catch (error) {
        return respondError(c, problem, error, 'POST /coworkers/:key/threads/:threadId/attachments/:attachmentId/dispatch');
      }
    },
  );
}
