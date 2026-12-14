// SPDX-License-Identifier: AGPL-3.0-only
// Shared SSRF-safe, rate-limited pre-save connector probe helper (#8835, PROBE-1).
// - Runs strictly at the API edge (apps/kernel/src/) over @ludy/kernel-runtime guardedRequest
//   with fixed provider origins only (never user-supplied base URLs), zero redirects, byte cap, and <= 8s timeout.
// - Enforces per-user, per-org, and per-process RateLimiter budgets and validates legalEntityId ownership before any outbound call.
// - Zero DB writes, never opens sealed DB credentials, never logs or echoes upstream raw response bodies or candidate secrets.
import {
  SEPAY_PRODUCTION_HOST,
  SEPAY_SANDBOX_HOST,
  SepayError,
  TINGEE_PRODUCTION_HOST,
  TINGEE_UAT_HOST,
  TingeeError,
  sepayBankFeed,
  tingeeBankFeed,
  type BankFeedAccount,
  type BankFeedProvider,
  type Fetch,
} from '@ludy/bank-feed';
import type { BankFeedTestSepay, BankFeedTestTingee, ConnectorProbeMeta, ConnectorProbeResult, MisaAmisTestDraft } from '@ludy/kernel-contract';
import { DomainError, EgressError, guardedRequest, type Actor, type GuardedRequest, type Runtime } from '@ludy/kernel-runtime';
import { parseTaxCode } from '@ludy/l10n-vn';
import { AMIS_DICTIONARIES, AMIS_HOSTS, AmisError, type AmisClient, type AmisRequest, type AmisResponse, type AmisTransport } from '@ludy/misa-amis';
import { RateLimiter, type RateLimitDecision } from './rate-limit.ts';

export const CONNECTOR_PROBE_TIMEOUT_MS = 8_000;
export const CONNECTOR_PROBE_MAX_BYTES = 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// Fixed provider host allowlists. User input can never supply or override a base URL or host.
export const CONNECTOR_PROBE_ALLOWED_HOSTS = {
  tingee: [TINGEE_PRODUCTION_HOST, TINGEE_UAT_HOST] as readonly string[],
  sepay: [SEPAY_PRODUCTION_HOST, SEPAY_SANDBOX_HOST] as readonly string[],
  misa: AMIS_HOSTS as readonly string[],
} as const;

const TINGEE_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.tingee);
const SEPAY_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.sepay);
const MISA_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.misa);

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bBasic\s+[A-Za-z0-9+/=]+/gi,
  /\b(?:authorization|x-signature|clientid|client-id|x-api-key)\s*[:=]\s*[^\s,;}"']+/gi,
  /\b(?:access_code|accessCode|secretToken|secret_token|apiToken|api_token|webhookSecret|webhook_secret)["']?\s*[:=]\s*["']?[^\s,;}"']+/gi,
];

/**
 * Scrubs any candidate secret values and common credential header/key patterns from a string.
 * Used as defense in depth on diagnostic messages and optional account labels.
 */
export function scrubSecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text;
  const candidates = secrets
    .filter((value): value is string => typeof value === 'string')
    .flatMap((value) => {
      const trimmed = value.trim();
      return trimmed && trimmed !== value ? [value, trimmed] : trimmed ? [trimmed] : [];
    })
    .filter((value) => value.length >= 3)
    .sort((a, b) => b.length - a.length);

  for (const secret of candidates) {
    out = out.split(secret).join('[REDACTED]');
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  return out;
}

function sanitizeLabel(raw: unknown, secrets: readonly (string | undefined | null)[]): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  const collapsed = scrubSecrets(cleaned.replace(/\s+/g, ' ').trim(), secrets).slice(0, 200).trim();
  if (!collapsed || collapsed.includes('[REDACTED]')) return undefined;
  return collapsed;
}

export interface GuardedProbeFetchOptions {
  request?: typeof guardedRequest | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
}

function normalizeHeaders(raw: RequestInit['headers']): Record<string, string> {
  if (!raw) return {};
  if (raw instanceof Headers) {
    const out: Record<string, string> = {};
    raw.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [key, value] of raw) {
      if (typeof key === 'string' && typeof value === 'string') out[key] = value;
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

function normalizeBody(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new EgressError('invalid_url', 'unsupported probe body type');
}

function normalizeMethod(raw: string | undefined): GuardedRequest['method'] {
  const upper = (raw ?? 'GET').toUpperCase();
  if (upper === 'GET' || upper === 'POST' || upper === 'PUT' || upper === 'DELETE' || upper === 'PATCH' || upper === 'REPORT') {
    return upper;
  }
  throw new EgressError('invalid_url', 'unsupported probe HTTP method');
}

/**
 * Builds a Fetch implementation routed strictly through @ludy/kernel-runtime guardedRequest:
 * HTTPS only, fixed host allowlist, zero redirects, bounded timeout (<= 8s), and bounded byte cap.
 */
export function createGuardedProbeFetch(allowedHosts: readonly string[], options: GuardedProbeFetchOptions = {}): Fetch {
  const allowed = new Set(allowedHosts);
  const runRequest = options.request ?? guardedRequest;
  const timeoutMs = Math.min(Math.max(1, options.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS), CONNECTOR_PROBE_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? CONNECTOR_PROBE_MAX_BYTES), CONNECTOR_PROBE_MAX_BYTES);

  return async (input: string, init?: RequestInit): Promise<Response> => {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new EgressError('invalid_url', 'invalid probe URL');
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443') || !allowed.has(url.hostname)) {
      throw new EgressError('blocked', 'probe host not in fixed provider allowlist');
    }
    const body = normalizeBody(init?.body);
    const answer = await runRequest(
      url.toString(),
      {
        method: normalizeMethod(init?.method),
        headers: normalizeHeaders(init?.headers),
        ...(body !== undefined ? { body } : {}),
      },
      {
        timeoutMs,
        maxBytes,
        overLimit: 'fail',
        maxRedirects: 0,
        httpsOnly: true,
        hostAllowed: (host) => allowed.has(host),
        accept: 'application/json',
      },
    );
    const responseHeaders = new Headers();
    if (answer.contentType) responseHeaders.set('content-type', answer.contentType);
    for (const [k, v] of Object.entries(answer.headers ?? {})) {
      if (!responseHeaders.has(k)) responseHeaders.set(k, v);
    }
    const responseBody = NULL_BODY_STATUSES.has(answer.status) ? null : new Uint8Array(answer.body);
    return new Response(responseBody, { status: answer.status, headers: responseHeaders });
  };
}

/**
 * Dedicated SSRF-safe MISA AMIS/ASP probe transport routed through guardedRequest (<= 8s, zero redirects, AMIS_HOSTS only).
 */
export function createGuardedAmisProbeTransport(options: GuardedProbeFetchOptions = {}): AmisTransport {
  const runRequest = options.request ?? guardedRequest;
  const timeoutMs = Math.min(Math.max(1, options.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS), CONNECTOR_PROBE_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? CONNECTOR_PROBE_MAX_BYTES), CONNECTOR_PROBE_MAX_BYTES);

  return async (call: AmisRequest): Promise<AmisResponse> => {
    let url: URL;
    try {
      url = new URL(call.url);
    } catch {
      throw new AmisError('unreachable');
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || (url.port !== '' && url.port !== '443') || !MISA_HOST_SET.has(url.hostname)) {
      throw new AmisError('unreachable');
    }
    try {
      const answer = await runRequest(
        url.toString(),
        { method: call.method, headers: call.headers, body: Buffer.from(call.body, 'utf8') },
        {
          timeoutMs,
          maxBytes,
          overLimit: 'fail',
          maxRedirects: 0,
          httpsOnly: true,
          hostAllowed: (host) => MISA_HOST_SET.has(host),
          accept: 'application/json',
        },
      );
      return { status: answer.status, body: answer.body.toString('utf8') };
    } catch (error) {
      if (!(error instanceof EgressError)) throw new AmisError('lost_answer');
      if (error.code === 'invalid_url' || error.code === 'blocked' || error.code === 'dns') throw new AmisError('unreachable');
      throw new AmisError(error.code === 'timeout' ? 'timeout' : 'lost_answer');
    }
  };
}

export interface ConnectorProbeRateLimiterOptions {
  perUserPerMinute?: number | undefined;
  perOrgPerMinute?: number | undefined;
  perProcessPerMinute?: number | undefined;
  now?: (() => number) | undefined;
}

/**
 * Three-tier in-process rate limiter for pre-save connector probes:
 * per-user (within org), per-org, and per-process.
 * Refunds narrower buckets if a broader bucket refuses the request.
 */
export class ConnectorProbeRateLimiter {
  private readonly perUser: RateLimiter;
  private readonly perOrg: RateLimiter;
  private readonly perProcess: RateLimiter;

  constructor(options: ConnectorProbeRateLimiterOptions = {}) {
    const clock = options.now ? { now: options.now } : {};
    this.perUser = new RateLimiter({ perMinute: options.perUserPerMinute ?? 6, ...clock });
    this.perOrg = new RateLimiter({ perMinute: options.perOrgPerMinute ?? 15, ...clock });
    this.perProcess = new RateLimiter({ perMinute: options.perProcessPerMinute ?? 60, maxKeys: 1, ...clock });
  }

  take(orgId: string, userId: string): RateLimitDecision {
    const userKey = `${orgId}:${userId}`;
    const userTicket = this.perUser.take(userKey);
    if (!userTicket.allowed) return userTicket;
    const orgTicket = this.perOrg.take(orgId);
    if (!orgTicket.allowed) {
      this.perUser.refund(userKey);
      return orgTicket;
    }
    const processTicket = this.perProcess.take('all');
    if (!processTicket.allowed) {
      this.perOrg.refund(orgId);
      this.perUser.refund(userKey);
      return processTicket;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export interface ConnectorProbeCommonDeps {
  limiter: ConnectorProbeRateLimiter;
  request?: typeof guardedRequest | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}

export interface TingeeProbeDeps extends ConnectorProbeCommonDeps {
  // Configured host from deployment (production or UAT). When provider is supplied directly (tests), its hosts are still checked.
  host?: typeof TINGEE_PRODUCTION_HOST | typeof TINGEE_UAT_HOST | undefined;
  provider?: BankFeedProvider | undefined;
}

export interface SepayProbeDeps extends ConnectorProbeCommonDeps {
  host?: typeof SEPAY_PRODUCTION_HOST | typeof SEPAY_SANDBOX_HOST | undefined;
  provider?: BankFeedProvider | undefined;
}

export interface MisaProbeDeps extends ConnectorProbeCommonDeps {
  runtime: Pick<Runtime, 'query'>;
  misaAmisProbeClient?: AmisClient | undefined;
  misaAspProbeClient?: AmisClient | undefined;
}

function requireUserActor(actor: Actor): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tài khoản người dùng mới kiểm tra được kết nối');
  }
  return actor.userId;
}

function withProbeTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  const bounded = Math.min(Math.max(1, ms), CONNECTOR_PROBE_TIMEOUT_MS);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new EgressError('timeout', 'connector probe timed out'));
    }, bounded);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function measureLatency(startMs: number, now: () => number): number {
  return Math.max(0, Math.round(now() - startMs));
}

function buildResult(
  base: Omit<ConnectorProbeResult, 'detailVi' | 'detailEn'> & { detailVi: string; detailEn: string },
  secrets: readonly (string | undefined | null)[],
): ConnectorProbeResult {
  const detailVi = scrubSecrets(base.detailVi, secrets);
  const detailEn = scrubSecrets(base.detailEn, secrets);
  const sanitizedLabel = base.meta?.accountLabel ? sanitizeLabel(base.meta.accountLabel, secrets) : undefined;
  const meta: ConnectorProbeMeta | undefined = base.meta
    ? {
        ...(base.meta.previewCount !== undefined ? { previewCount: base.meta.previewCount } : {}),
        ...(sanitizedLabel !== undefined ? { accountLabel: sanitizedLabel } : {}),
      }
    : undefined;
  const hasMeta = meta && (meta.previewCount !== undefined || meta.accountLabel !== undefined);
  return {
    ok: base.ok,
    state: base.state,
    latencyMs: base.latencyMs,
    detailVi,
    detailEn,
    ...(hasMeta ? { meta } : {}),
  };
}

function rateLimitedResult(retryAfterSeconds: number, latencyMs: number, secrets: readonly (string | undefined | null)[]): ConnectorProbeResult {
  const wait = Math.max(1, retryAfterSeconds);
  return buildResult(
    {
      ok: false,
      state: 'rate_limited',
      latencyMs,
      detailVi: `Đã kiểm tra kết nối quá nhiều lần. Vui lòng đợi ${wait} giây rồi thử lại.`,
      detailEn: `Too many connection tests. Please wait ${wait}s and try again.`,
    },
    secrets,
  );
}

function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function pickFirstAccountLabel(accounts: readonly BankFeedAccount[], secrets: readonly (string | undefined | null)[]): string | undefined {
  for (const account of accounts) {
    const label = sanitizeLabel(account.displayName, secrets);
    if (label) return label;
  }
  return undefined;
}

/**
 * Resolves a safe Tingee host from a configured BankFeedProvider's hosts list.
 */
export function resolveTingeeProbeHost(provider: BankFeedProvider): typeof TINGEE_PRODUCTION_HOST | typeof TINGEE_UAT_HOST {
  const host = provider.hosts[0];
  if (host === TINGEE_UAT_HOST) return TINGEE_UAT_HOST;
  if (host === TINGEE_PRODUCTION_HOST) return TINGEE_PRODUCTION_HOST;
  throw new DomainError('BANK_FEED_TINGEE_DISABLED', 404, 'Nguồn giao dịch Tingee chưa được bật trên máy chủ này');
}

/**
 * Resolves a safe SePay host from a configured BankFeedProvider's hosts list.
 */
export function resolveSepayProbeHost(provider: BankFeedProvider): typeof SEPAY_PRODUCTION_HOST | typeof SEPAY_SANDBOX_HOST {
  const host = provider.hosts[0];
  if (host === SEPAY_SANDBOX_HOST) return SEPAY_SANDBOX_HOST;
  if (host === SEPAY_PRODUCTION_HOST) return SEPAY_PRODUCTION_HOST;
  throw new DomainError('BANK_FEED_SEPAY_DISABLED', 404, 'Nguồn giao dịch SePay chưa được bật trên máy chủ này');
}

/**
 * Stateless pre-save probe for Tingee credentials.
 * Zero DB mutations; never persists, logs, or echoes credentials or upstream raw response bodies.
 */
export async function probeTingeeDraft(
  deps: TingeeProbeDeps,
  actor: Actor,
  orgId: string,
  input: BankFeedTestTingee,
): Promise<ConnectorProbeResult> {
  const userId = requireUserActor(actor);
  const now = deps.now ?? Date.now;
  const started = now();
  const clientId = input.clientId.trim();
  const secretToken = input.secretToken.trim();
  const secrets = [input.clientId, input.secretToken, clientId, secretToken];

  if (!clientId || !secretToken || hasControlCharacter(clientId) || hasControlCharacter(secretToken)) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Client ID hoặc Secret Token không hợp lệ. Vui lòng kiểm tra lại.',
        detailEn: 'Client ID or Secret Token is invalid. Please check your input.',
      },
      secrets,
    );
  }

  const ticket = deps.limiter.take(orgId, userId);
  if (!ticket.allowed) {
    return rateLimitedResult(ticket.retryAfterSeconds, measureLatency(started, now), secrets);
  }

  const host = deps.host ?? TINGEE_PRODUCTION_HOST;
  if (!TINGEE_HOST_SET.has(host)) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: 'Không thể kết nối tới máy chủ Tingee do cấu hình máy chủ không hợp lệ.',
        detailEn: 'Could not reach Tingee due to an invalid server host configuration.',
      },
      secrets,
    );
  }

  const timeoutMs = Math.min(deps.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS, CONNECTOR_PROBE_TIMEOUT_MS);
  const provider =
    deps.provider ??
    tingeeBankFeed({
      fetch: createGuardedProbeFetch([host], { request: deps.request, timeoutMs }),
      host,
    });

  if (!provider.hosts.every((h) => TINGEE_HOST_SET.has(h))) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: 'Không thể kết nối tới máy chủ Tingee do cấu hình tên miền không hợp lệ.',
        detailEn: 'Could not reach Tingee because the configured host is not allowlisted.',
      },
      secrets,
    );
  }

  const secret = JSON.stringify({ clientId, secretToken });
  try {
    const accounts = await withProbeTimeout(provider.accounts(secret), timeoutMs);
    const latencyMs = measureLatency(started, now);
    const accountLabel = pickFirstAccountLabel(accounts, secrets);
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi:
          accounts.length > 0
            ? `Kết nối Tingee hợp lệ, tìm thấy ${accounts.length} tài khoản ngân hàng (chưa lưu).`
            : 'Kết nối Tingee hợp lệ, chưa thấy tài khoản ngân hàng nào được cấp quyền (chưa lưu).',
        detailEn:
          accounts.length > 0
            ? `Tingee connection valid, found ${accounts.length} bank account(s) (not saved yet).`
            : 'Tingee connection valid, no authorized bank accounts found yet (not saved yet).',
        meta: {
          previewCount: accounts.length,
          ...(accountLabel ? { accountLabel } : {}),
        },
      },
      secrets,
    );
  } catch (error) {
    const latencyMs = measureLatency(started, now);
    if (error instanceof EgressError && error.code === 'timeout') {
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: 'Hết thời gian chờ phản hồi từ Tingee (8 giây). Hãy thử lại sau.',
          detailEn: 'Timed out waiting for Tingee (8 seconds). Please try again later.',
        },
        secrets,
      );
    }
    if (error instanceof TingeeError) {
      if (error.kind === 'credentials') {
        return buildResult(
          {
            ok: false,
            state: 'auth_failed',
            latencyMs,
            detailVi: 'Tingee không chấp nhận Client ID hoặc Secret Token này. Hãy kiểm tra lại trong cổng Tingee.',
            detailEn: 'Tingee rejected this Client ID or Secret Token. Check your credentials in the Tingee portal.',
          },
          secrets,
        );
      }
      if (error.kind === 'rate_limited') {
        return buildResult(
          {
            ok: false,
            state: 'rate_limited',
            latencyMs,
            detailVi: 'Tingee báo gọi quá nhanh; hãy đợi một lát rồi thử lại.',
            detailEn: 'Tingee rate-limited this request; wait a moment and try again.',
          },
          secrets,
        );
      }
      if (error.kind === 'config') {
        return buildResult(
          {
            ok: false,
            state: 'invalid_input',
            latencyMs,
            detailVi: 'Định dạng Client ID hoặc Secret Token không hợp lệ.',
            detailEn: 'Client ID or Secret Token format is invalid.',
          },
          secrets,
        );
      }
      if (error.kind === 'clock') {
        return buildResult(
          {
            ok: false,
            state: 'unreachable',
            latencyMs,
            detailVi: 'Giờ của máy chủ lệch quá xa so với Tingee; hãy kiểm tra lại giờ hệ thống rồi thử lại.',
            detailEn: 'Server clock is out of sync with Tingee; check the system clock and try again.',
          },
          secrets,
        );
      }
    }
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs,
        detailVi: 'Không kết nối được tới Tingee lúc này. Hãy thử lại sau.',
        detailEn: 'Could not reach Tingee right now. Please try again later.',
      },
      secrets,
    );
  }
}

/**
 * Stateless pre-save probe for SePay credentials.
 * Zero DB mutations; never persists, logs, or echoes credentials or upstream raw response bodies.
 */
export async function probeSepayDraft(
  deps: SepayProbeDeps,
  actor: Actor,
  orgId: string,
  input: BankFeedTestSepay,
): Promise<ConnectorProbeResult> {
  const userId = requireUserActor(actor);
  const now = deps.now ?? Date.now;
  const started = now();
  const apiToken = input.apiToken.trim();
  const webhookSecret = input.webhookSecret?.trim();
  const secrets = [input.apiToken, input.webhookSecret, apiToken, webhookSecret];

  if (!apiToken || !/^[\x21-\x7e]+$/.test(apiToken) || (webhookSecret !== undefined && (!webhookSecret || hasControlCharacter(webhookSecret)))) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Mã API SePay hoặc Secret Key không hợp lệ. Vui lòng kiểm tra lại.',
        detailEn: 'SePay API token or webhook Secret Key is invalid. Please check your input.',
      },
      secrets,
    );
  }

  const ticket = deps.limiter.take(orgId, userId);
  if (!ticket.allowed) {
    return rateLimitedResult(ticket.retryAfterSeconds, measureLatency(started, now), secrets);
  }

  const host = deps.host ?? SEPAY_PRODUCTION_HOST;
  if (!SEPAY_HOST_SET.has(host)) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: 'Không thể kết nối tới máy chủ SePay do cấu hình máy chủ không hợp lệ.',
        detailEn: 'Could not reach SePay due to an invalid server host configuration.',
      },
      secrets,
    );
  }

  const timeoutMs = Math.min(deps.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS, CONNECTOR_PROBE_TIMEOUT_MS);
  const provider =
    deps.provider ??
    sepayBankFeed({
      fetch: createGuardedProbeFetch([host], { request: deps.request, timeoutMs }),
      host,
    });

  if (!provider.hosts.every((h) => SEPAY_HOST_SET.has(h))) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: 'Không thể kết nối tới máy chủ SePay do cấu hình tên miền không hợp lệ.',
        detailEn: 'Could not reach SePay because the configured host is not allowlisted.',
      },
      secrets,
    );
  }

  const secret = JSON.stringify({
    apiToken,
    ...(webhookSecret ? { webhookSecret } : {}),
  });
  try {
    const accounts = await withProbeTimeout(provider.accounts(secret), timeoutMs);
    const latencyMs = measureLatency(started, now);
    const accountLabel = pickFirstAccountLabel(accounts, secrets);
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi:
          accounts.length > 0
            ? `Kết nối SePay hợp lệ, tìm thấy ${accounts.length} tài khoản ngân hàng (chưa lưu).`
            : 'Kết nối SePay hợp lệ nhưng chưa có tài khoản ngân hàng nào đang hoạt động trong SePay (chưa lưu).',
        detailEn:
          accounts.length > 0
            ? `SePay connection valid, found ${accounts.length} bank account(s) (not saved yet).`
            : 'SePay connection valid, but no active bank accounts were found in SePay yet (not saved yet).',
        meta: {
          previewCount: accounts.length,
          ...(accountLabel ? { accountLabel } : {}),
        },
      },
      secrets,
    );
  } catch (error) {
    const latencyMs = measureLatency(started, now);
    if (error instanceof EgressError && error.code === 'timeout') {
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: 'Hết thời gian chờ phản hồi từ SePay (8 giây). Hãy thử lại sau.',
          detailEn: 'Timed out waiting for SePay (8 seconds). Please try again later.',
        },
        secrets,
      );
    }
    if (error instanceof SepayError) {
      if (error.kind === 'credentials') {
        return buildResult(
          {
            ok: false,
            state: 'auth_failed',
            latencyMs,
            detailVi: 'SePay không chấp nhận mã API này. Hãy kiểm tra lại trong trang quản trị SePay.',
            detailEn: 'SePay rejected this API token. Check your token in the SePay dashboard.',
          },
          secrets,
        );
      }
      if (error.kind === 'rate_limited') {
        return buildResult(
          {
            ok: false,
            state: 'rate_limited',
            latencyMs,
            detailVi: 'SePay báo gọi quá nhanh; hãy đợi một lát rồi thử lại.',
            detailEn: 'SePay rate-limited this request; wait a moment and try again.',
          },
          secrets,
        );
      }
      if (error.kind === 'config') {
        return buildResult(
          {
            ok: false,
            state: 'invalid_input',
            latencyMs,
            detailVi: 'Định dạng mã API SePay không hợp lệ.',
            detailEn: 'SePay API token format is invalid.',
          },
          secrets,
        );
      }
    }
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs,
        detailVi: 'Không kết nối được tới SePay lúc này. Hãy thử lại sau.',
        detailEn: 'Could not reach SePay right now. Please try again later.',
      },
      secrets,
    );
  }
}

function normalizeTaxCodeOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return parseTaxCode(trimmed)?.normalized ?? trimmed;
}

function readCompanyTaxCode(company: Readonly<Record<string, unknown>> | null): string | null {
  if (!company) return null;
  for (const key of ['company_tax_code', 'tax_code', 'CompanyTaxCode', 'TaxCode']) {
    const normalized = normalizeTaxCodeOrNull(company[key]);
    if (normalized) return normalized;
  }
  return null;
}

function readCompanyName(company: Readonly<Record<string, unknown>> | null, secrets: readonly (string | undefined | null)[]): string | undefined {
  if (!company) return undefined;
  for (const key of ['company_name', 'CompanyName', 'organization_name', 'OrganizationName', 'name']) {
    const label = sanitizeLabel(company[key], secrets);
    if (label) return label;
  }
  return undefined;
}

interface LegalEntityRow {
  id: string;
  name?: string | null;
  taxCode: string | null;
  isDefault: boolean;
}

/**
 * Stateless pre-save probe for MISA AMIS Kế toán / MISA ASP draft connections.
 * Validates legalEntityId ownership against orgId BEFORE any outbound call.
 * Zero DB mutations; never persists, logs, or echoes access codes or upstream raw response bodies.
 */
export async function probeMisaDraft(
  deps: MisaProbeDeps,
  actor: Actor,
  orgId: string,
  input: MisaAmisTestDraft,
): Promise<ConnectorProbeResult> {
  const userId = requireUserActor(actor);
  const now = deps.now ?? Date.now;
  const started = now();
  const product = input.product ?? 'amis';
  const productLabel = product === 'asp' ? 'MISA ASP' : 'MISA AMIS';
  const accessCode = input.accessCode.trim();
  const secrets = [input.accessCode, accessCode];

  if (!accessCode || hasControlCharacter(accessCode)) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: `Mã kết nối ${productLabel} không hợp lệ. Vui lòng kiểm tra lại.`,
        detailEn: `${productLabel} connection code is invalid. Please check your input.`,
      },
      secrets,
    );
  }

  // Validate legalEntityId ownership BEFORE any outbound network call or rate-limit burn.
  const entities = await deps.runtime.query<LegalEntityRow[]>('finance.legal_entities.list', {}, { actor, orgId });
  let selectedEntity: LegalEntityRow | undefined;
  if (input.legalEntityId !== undefined && input.legalEntityId !== null) {
    selectedEntity = entities.find((e) => e.id === input.legalEntityId);
    if (!selectedEntity) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân trong tổ chức này');
    }
  } else {
    selectedEntity = entities.find((e) => e.isDefault) ?? entities[0];
  }

  const client = product === 'asp' ? deps.misaAspProbeClient : deps.misaAmisProbeClient;
  if (!client) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: `Bộ kết nối ${productLabel} chưa được bật trên hệ thống này.`,
        detailEn: `The ${productLabel} connector is not enabled on this deployment.`,
      },
      secrets,
    );
  }

  const ticket = deps.limiter.take(orgId, userId);
  if (!ticket.allowed) {
    return rateLimitedResult(ticket.retryAfterSeconds, measureLatency(started, now), secrets);
  }

  const timeoutMs = Math.min(deps.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS, CONNECTOR_PROBE_TIMEOUT_MS);
  const connection = { accessCode, orgCompanyCode: 'probe' };

  try {
    if (product === 'asp') {
      const rows = await withProbeTimeout(
        client.dictionary(connection, { dataType: AMIS_DICTIONARIES.account, skip: 0, take: 1 }, { freshToken: true }),
        timeoutMs,
      );
      const latencyMs = measureLatency(started, now);
      return buildResult(
        {
          ok: true,
          state: 'ok',
          latencyMs,
          detailVi: 'Kết nối MISA ASP hợp lệ, đã xác thực mã kết nối (chưa lưu).',
          detailEn: 'MISA ASP connection valid, connection code verified (not saved yet).',
          meta: { previewCount: rows.length },
        },
        secrets,
      );
    }

    const company = await withProbeTimeout(client.companyInfo(connection, null, { freshToken: true }), timeoutMs);
    const latencyMs = measureLatency(started, now);
    const entityTax = normalizeTaxCodeOrNull(selectedEntity?.taxCode ?? null);
    const companyTax = readCompanyTaxCode(company);
    if (entityTax && companyTax && entityTax !== companyTax) {
      return buildResult(
        {
          ok: false,
          state: 'invalid_input',
          latencyMs,
          detailVi: 'Mã số thuế trên MISA AMIS không khớp với pháp nhân đã chọn.',
          detailEn: 'Tax code in MISA AMIS does not match the selected legal entity.',
        },
        secrets,
      );
    }

    const companyLabel = readCompanyName(company, secrets);
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi: 'Kết nối MISA AMIS hợp lệ, đã xác nhận đơn vị kế toán (chưa lưu).',
        detailEn: 'MISA AMIS connection valid, accounting entity verified (not saved yet).',
        ...(companyLabel ? { meta: { accountLabel: companyLabel } } : {}),
      },
      secrets,
    );
  } catch (error) {
    const latencyMs = measureLatency(started, now);
    if (error instanceof EgressError && error.code === 'timeout') {
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: `Hết thời gian chờ phản hồi từ ${productLabel} (8 giây). Hãy thử lại sau.`,
          detailEn: `Timed out waiting for ${productLabel} (8 seconds). Please try again later.`,
        },
        secrets,
      );
    }
    if (error instanceof AmisError) {
      if (error.kind === 'credentials' || error.kind === 'token' || error.kind === 'refused') {
        return buildResult(
          {
            ok: false,
            state: 'auth_failed',
            latencyMs,
            detailVi: `${productLabel} không chấp nhận mã kết nối này hoặc mã không có quyền truy cập. Hãy kiểm tra lại trong ${productLabel}.`,
            detailEn: `${productLabel} rejected this connection code or lacks access permission. Check your code in ${productLabel}.`,
          },
          secrets,
        );
      }
      if (error.kind === 'timeout') {
        return buildResult(
          {
            ok: false,
            state: 'unreachable',
            latencyMs,
            detailVi: `Hết thời gian chờ phản hồi từ ${productLabel} (8 giây). Hãy thử lại sau.`,
            detailEn: `Timed out waiting for ${productLabel} (8 seconds). Please try again later.`,
          },
          secrets,
        );
      }
      if (error.kind === 'invalid_request') {
        return buildResult(
          {
            ok: false,
            state: 'invalid_input',
            latencyMs,
            detailVi: `Thông tin kết nối ${productLabel} không hợp lệ. Vui lòng kiểm tra lại.`,
            detailEn: `${productLabel} connection parameters are invalid. Please check your input.`,
          },
          secrets,
        );
      }
    }
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs,
        detailVi: `Không kết nối được tới máy chủ ${productLabel} lúc này. Hãy thử lại sau.`,
        detailEn: `Could not reach ${productLabel} right now. Please try again later.`,
      },
      secrets,
    );
  }
}
