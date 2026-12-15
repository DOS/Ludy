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
import {
  EInvoiceProviderError,
  MISA_HOSTS as EINVOICE_MISA_HOSTS,
  SANDBOX_EINVOICE_SECRET,
  createMisaEInvoiceProvider,
  type ConnectionState as EInvoiceConnectionState,
  type EInvoiceProvider,
  type MisaRequest as EInvoiceMisaRequest,
  type MisaResponse as EInvoiceMisaResponse,
  type MisaTransport as EInvoiceMisaTransport,
} from '@ludy/einvoice';
import type {
  BankFeedTestSepay,
  BankFeedTestTingee,
  ConnectorProbeMeta,
  ConnectorProbeResult,
  EInvoiceTestDraft,
  MarketplaceTestDraft,
  MisaAmisTestDraft,
} from '@ludy/kernel-contract';
import { DomainError, EgressError, guardedRequest, type Actor, type GuardedRequest, type Runtime } from '@ludy/kernel-runtime';
import { parseTaxCode } from '@ludy/l10n-vn';
import { AMIS_DICTIONARIES, AMIS_HOSTS, AmisError, type AmisClient, type AmisRequest, type AmisResponse, type AmisTransport } from '@ludy/misa-amis';
import {
  MarketplaceProviderError,
  SANDBOX_MARKETPLACE_SECRET,
  type MarketplaceProvider,
  type MarketplaceTestResult,
} from '@ludy/mod-finance';
import { LAZADA_HOSTS } from './marketplace-lazada.ts';
import { SHOPEE_HOSTS } from './marketplace-shopee.ts';
import { TIKTOK_HOSTS } from './marketplace-tiktok.ts';
import { RateLimiter, type RateLimitDecision } from './rate-limit.ts';

export const CONNECTOR_PROBE_TIMEOUT_MS = 8_000;
export const CONNECTOR_PROBE_MAX_BYTES = 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

// Fixed provider host allowlists. User input can never supply or override a base URL or host.
export const CONNECTOR_PROBE_ALLOWED_HOSTS = {
  tingee: [TINGEE_PRODUCTION_HOST, TINGEE_UAT_HOST] as readonly string[],
  sepay: [SEPAY_PRODUCTION_HOST, SEPAY_SANDBOX_HOST] as readonly string[],
  misa: AMIS_HOSTS as readonly string[],
  einvoiceMisa: EINVOICE_MISA_HOSTS as readonly string[],
  marketplaceLazada: LAZADA_HOSTS as readonly string[],
  marketplaceShopee: SHOPEE_HOSTS as readonly string[],
  marketplaceTiktok: TIKTOK_HOSTS as readonly string[],
} as const;

const TINGEE_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.tingee);
const SEPAY_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.sepay);
const MISA_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.misa);
const EINVOICE_MISA_HOST_SET = new Set<string>(CONNECTOR_PROBE_ALLOWED_HOSTS.einvoiceMisa);
const MARKETPLACE_HOST_SET = new Set<string>([
  ...CONNECTOR_PROBE_ALLOWED_HOSTS.marketplaceLazada,
  ...CONNECTOR_PROBE_ALLOWED_HOSTS.marketplaceShopee,
  ...CONNECTOR_PROBE_ALLOWED_HOSTS.marketplaceTiktok,
]);

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bBasic\s+[A-Za-z0-9+/=]+/gi,
  /\b(?:authorization|x-signature|clientid|client-id|x-api-key)\s*[:=]\s*[^\s,;}"']+/gi,
  /\b(?:access_code|accessCode|secretToken|secret_token|apiToken|api_token|webhookSecret|webhook_secret|clientSecret|client_secret|appSecret|app_secret|partnerKey|partner_key|password)\s*["']?\s*[:=]\s*["']?[^\s,;}"']+/gi,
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

export function withProbeTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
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

export function measureLatency(startMs: number, now: () => number): number {
  return Math.max(0, Math.round(now() - startMs));
}

export function buildConnectorProbeResult(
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

const buildResult = buildConnectorProbeResult;

export function rateLimitedProbeResult(retryAfterSeconds: number, latencyMs: number, secrets: readonly (string | undefined | null)[]): ConnectorProbeResult {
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

const rateLimitedResult = rateLimitedProbeResult;

export function hasControlCharacter(value: string): boolean {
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
    if (!selectedEntity) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân trong tổ chức này');
    }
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

/**
 * Dedicated SSRF-safe MISA meInvoice probe transport routed through guardedRequest (<= 8s, zero redirects, EINVOICE_MISA_HOSTS only).
 */
export function createGuardedMisaEInvoiceProbeTransport(options: GuardedProbeFetchOptions = {}): EInvoiceMisaTransport {
  const runRequest = options.request ?? guardedRequest;
  const timeoutMs = Math.min(Math.max(1, options.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS), CONNECTOR_PROBE_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? CONNECTOR_PROBE_MAX_BYTES), CONNECTOR_PROBE_MAX_BYTES);

  return async (call: EInvoiceMisaRequest): Promise<EInvoiceMisaResponse> => {
    let url: URL;
    try {
      url = new URL(call.url);
    } catch {
      throw new EInvoiceProviderError('unreachable');
    }
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      (url.port !== '' && url.port !== '443') ||
      !EINVOICE_MISA_HOST_SET.has(url.hostname)
    ) {
      throw new EInvoiceProviderError('unreachable');
    }
    try {
      const answer = await runRequest(
        url.toString(),
        {
          method: call.method,
          headers: call.headers,
          ...(call.body !== null ? { body: Buffer.from(call.body, 'utf8') } : {}),
        },
        {
          timeoutMs,
          maxBytes,
          overLimit: 'fail',
          maxRedirects: 0,
          httpsOnly: true,
          hostAllowed: (host) => EINVOICE_MISA_HOST_SET.has(host),
          accept: 'application/json',
        },
      );
      return { status: answer.status, body: answer.body.toString('utf8') };
    } catch (error) {
      if (!(error instanceof EgressError)) throw new EInvoiceProviderError('lost_answer');
      if (error.code === 'invalid_url' || error.code === 'blocked' || error.code === 'dns') throw new EInvoiceProviderError('unreachable');
      throw new EInvoiceProviderError(error.code === 'timeout' ? 'timeout' : 'lost_answer');
    }
  };
}

export interface EInvoiceProbeDeps extends ConnectorProbeCommonDeps {
  runtime: Pick<Runtime, 'query'>;
  provider: EInvoiceProvider;
  // Optional pre-built MISA probe provider (tests); production builds a guarded one per call.
  misaProbeProvider?: EInvoiceProvider | undefined;
}

function mapEInvoiceState(
  state: EInvoiceConnectionState,
  providerLabel: string,
  latencyMs: number,
  secrets: readonly (string | undefined | null)[],
): ConnectorProbeResult {
  switch (state) {
    case 'wrong_credentials':
      return buildResult(
        {
          ok: false,
          state: 'auth_failed',
          latencyMs,
          detailVi: `${providerLabel} không chấp nhận thông tin đăng nhập này. Hãy kiểm tra lại tài khoản và khóa API.`,
          detailEn: `${providerLabel} rejected these credentials. Please check your account and API keys.`,
        },
        secrets,
      );
    case 'api_not_enabled':
      return buildResult(
        {
          ok: false,
          state: 'auth_failed',
          latencyMs,
          detailVi: `Tài khoản ${providerLabel} chưa bật quyền kết nối API hóa đơn điện tử.`,
          detailEn: `This ${providerLabel} account does not have e-invoice API access enabled yet.`,
        },
        secrets,
      );
    case 'ip_not_allowed':
      return buildResult(
        {
          ok: false,
          state: 'auth_failed',
          latencyMs,
          detailVi: `${providerLabel} từ chối địa chỉ IP của máy chủ. Hãy kiểm tra danh sách IP cho phép trên ${providerLabel}.`,
          detailEn: `${providerLabel} blocked the server IP address. Check your IP allowlist in ${providerLabel}.`,
        },
        secrets,
      );
    case 'signing_needs_person':
      return buildResult(
        {
          ok: false,
          state: 'invalid_input',
          latencyMs,
          detailVi: `Tài khoản ${providerLabel} chưa có chứng thư số ký từ xa (HSM). Ludy không hỗ trợ ký bằng USB Token trên máy cá nhân.`,
          detailEn: `This ${providerLabel} account has no remote HSM signing certificate. Local USB token signing is not supported.`,
        },
        secrets,
      );
    case 'unreachable':
    case 'works':
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: `Không kết nối được tới ${providerLabel} lúc này. Hãy thử lại sau.`,
          detailEn: `Could not reach ${providerLabel} right now. Please try again later.`,
        },
        secrets,
      );
  }
}

/**
 * Stateless pre-save probe for E-Invoice draft connections (sandbox & misa, #8836 PROBE-2).
 * Validates legalEntityId ownership against orgId BEFORE any outbound call or rate-limit burn.
 * Zero DB mutations; never persists, logs, or echoes credentials or upstream raw response bodies.
 */
export async function probeEInvoiceDraft(
  deps: EInvoiceProbeDeps,
  actor: Actor,
  orgId: string,
  input: EInvoiceTestDraft,
): Promise<ConnectorProbeResult> {
  const userId = requireUserActor(actor);
  const now = deps.now ?? Date.now;
  const started = now();
  const provider = deps.provider;
  const providerLabel = provider.hosts.length === 0 ? 'Nhà cung cấp hóa đơn thử nghiệm' : provider.id === 'misa' ? 'MISA meInvoice' : provider.id;
  const rawValues = Object.values(input.fields);
  const trimmedFields: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.fields)) {
    trimmedFields[key] = value.trim();
  }
  const secrets = [...rawValues, ...Object.values(trimmedFields)];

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
    if (!selectedEntity) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân trong tổ chức này');
    }
  }

  if (provider.capabilities.signing === 'seller_token') {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Nhà cung cấp này ký hóa đơn bằng chữ ký số trên máy cá nhân, Ludy không hỗ trợ.',
        detailEn: 'This provider requires a local seller signing token, which Ludy does not support.',
      },
      secrets,
    );
  }

  const fieldKeys = Object.keys(input.fields);
  const exactKeys =
    fieldKeys.length === provider.connectFields.length &&
    provider.connectFields.every((name) => Object.hasOwn(input.fields, name));
  if (
    !exactKeys ||
    provider.connectFields.some((name) => {
      const val = trimmedFields[name] ?? '';
      return !val || hasControlCharacter(val);
    })
  ) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Hãy nhập đầy đủ thông tin kết nối hợp lệ mà nhà cung cấp yêu cầu.',
        detailEn: 'Please provide all required valid connection fields for this provider.',
      },
      secrets,
    );
  }

  const entityTax = normalizeTaxCodeOrNull(selectedEntity?.taxCode ?? null);
  const providedTax = normalizeTaxCodeOrNull(input.sellerTaxCode ?? null) ?? normalizeTaxCodeOrNull(trimmedFields.taxCode ?? null);
  if (entityTax && providedTax && entityTax !== providedTax) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Mã số thuế nhập vào không khớp với pháp nhân đã chọn.',
        detailEn: 'Entered tax code does not match the selected legal entity.',
      },
      secrets,
    );
  }

  if (provider.hosts.length > 0 && !provider.hosts.every((h) => EINVOICE_MISA_HOST_SET.has(h))) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: `Không thể kết nối tới ${providerLabel} do cấu hình tên miền không hợp lệ.`,
        detailEn: `Could not reach ${providerLabel} because the configured host is not allowlisted.`,
      },
      secrets,
    );
  }

  const ticket = deps.limiter.take(orgId, userId);
  if (!ticket.allowed) {
    return rateLimitedResult(ticket.retryAfterSeconds, measureLatency(started, now), secrets);
  }

  const timeoutMs = Math.min(deps.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS, CONNECTOR_PROBE_TIMEOUT_MS);
  let probeProvider = provider;
  if (provider.hosts.length > 0) {
    if (deps.misaProbeProvider) {
      if (!deps.misaProbeProvider.hosts.every((h) => EINVOICE_MISA_HOST_SET.has(h))) {
        return buildResult(
          {
            ok: false,
            state: 'unreachable',
            latencyMs: measureLatency(started, now),
            detailVi: `Không thể kết nối tới ${providerLabel} do cấu hình tên miền không hợp lệ.`,
            detailEn: `Could not reach ${providerLabel} because the configured host is not allowlisted.`,
          },
          secrets,
        );
      }
      probeProvider = deps.misaProbeProvider;
    } else if (provider.id === 'misa') {
      probeProvider = createMisaEInvoiceProvider({
        transport: createGuardedMisaEInvoiceProbeTransport({ request: deps.request, timeoutMs }),
      });
    }
  }

  const secret = provider.hosts.length === 0 ? SANDBOX_EINVOICE_SECRET : JSON.stringify(trimmedFields);
  try {
    const outcome = await withProbeTimeout(
      (async () => {
        const state = await probeProvider.testConnection(secret);
        if (state !== 'works') return { state, templates: null };
        const templates = await probeProvider.listTemplates(secret);
        return { state, templates };
      })(),
      timeoutMs,
    );
    if (outcome.state !== 'works' || outcome.templates === null) {
      return mapEInvoiceState(outcome.state, providerLabel, measureLatency(started, now), secrets);
    }
    const latencyMs = measureLatency(started, now);
    const previewCount = outcome.templates.length;
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi:
          previewCount > 0
            ? `Kết nối ${providerLabel} hợp lệ, tìm thấy ${previewCount} mẫu ký hiệu hóa đơn (chưa lưu).`
            : `Kết nối ${providerLabel} hợp lệ, chưa thấy mẫu ký hiệu hóa đơn nào (chưa lưu).`,
        detailEn:
          previewCount > 0
            ? `${providerLabel} connection valid, found ${previewCount} invoice template(s) (not saved yet).`
            : `${providerLabel} connection valid, no invoice templates found yet (not saved yet).`,
        meta: { previewCount },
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
          detailVi: `Hết thời gian chờ phản hồi từ ${providerLabel} (8 giây). Hãy thử lại sau.`,
          detailEn: `Timed out waiting for ${providerLabel} (8 seconds). Please try again later.`,
        },
        secrets,
      );
    }
    if (error instanceof EInvoiceProviderError) {
      if (error.kind === 'credentials') {
        return mapEInvoiceState('wrong_credentials', providerLabel, latencyMs, secrets);
      }
      if (error.kind === 'timeout') {
        return buildResult(
          {
            ok: false,
            state: 'unreachable',
            latencyMs,
            detailVi: `Hết thời gian chờ phản hồi từ ${providerLabel} (8 giây). Hãy thử lại sau.`,
            detailEn: `Timed out waiting for ${providerLabel} (8 seconds). Please try again later.`,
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
        detailVi: `Không kết nối được tới ${providerLabel} lúc này. Hãy thử lại sau.`,
        detailEn: `Could not reach ${providerLabel} right now. Please try again later.`,
      },
      secrets,
    );
  }
}

export interface MarketplaceProbeDeps extends ConnectorProbeCommonDeps {
  runtime: Pick<Runtime, 'query'>;
  provider: MarketplaceProvider;
}

const MARKETPLACE_PUBLIC_ID_FIELDS = new Set(['appKey', 'serviceId', 'partnerId', 'shopId']);
const MARKETPLACE_NUMERIC_ID_FIELDS = new Set(['partnerId', 'shopId']);

function mapMarketplaceTestResult(
  state: MarketplaceTestResult,
  adapterLabel: string,
  latencyMs: number,
  secrets: readonly (string | undefined | null)[],
): ConnectorProbeResult {
  if (state === 'wrong_credentials' || state === 'api_not_enabled' || state === 'ip_not_allowed') {
    return buildResult(
      {
        ok: false,
        state: 'auth_failed',
        latencyMs,
        detailVi: `${adapterLabel} không chấp nhận thông tin kết nối này hoặc ứng dụng chưa được cấp quyền.`,
        detailEn: `${adapterLabel} rejected these credentials or the app lacks required permissions.`,
      },
      secrets,
    );
  }
  return buildResult(
    {
      ok: false,
      state: 'unreachable',
      latencyMs,
      detailVi: `Không kết nối được tới ${adapterLabel} lúc này. Hãy thử lại sau.`,
      detailEn: `Could not reach ${adapterLabel} right now. Please try again later.`,
    },
    secrets,
  );
}

/**
 * Stateless pre-save probe for Marketplace draft connections (sandbox & OAuth app-key validation, #8836 PROBE-2).
 * Validates legalEntityId ownership against orgId BEFORE any outbound call or rate-limit burn.
 * Zero DB mutations; never persists, logs, or echoes secrets or upstream raw response bodies.
 */
export async function probeMarketplaceDraft(
  deps: MarketplaceProbeDeps,
  actor: Actor,
  orgId: string,
  input: MarketplaceTestDraft,
): Promise<ConnectorProbeResult> {
  const userId = requireUserActor(actor);
  const now = deps.now ?? Date.now;
  const started = now();
  const provider = deps.provider;
  const adapterLabel = provider.hosts.length === 0 ? 'Sàn thử nghiệm' : provider.id;
  const trimmedFields: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.fields)) {
    trimmedFields[key] = value.trim();
  }
  const secretValues: string[] = [];
  for (const [key, value] of Object.entries(input.fields)) {
    if (!MARKETPLACE_PUBLIC_ID_FIELDS.has(key)) {
      secretValues.push(value, trimmedFields[key] ?? '');
    }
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
    if (!selectedEntity) {
      throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân trong tổ chức này');
    }
  }

  if (!Object.hasOwn(provider.capabilities.platforms, input.platform)) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Bộ kết nối này không hỗ trợ sàn thương mại điện tử đã chọn.',
        detailEn: 'This adapter does not support the selected marketplace platform.',
      },
      secretValues,
    );
  }

  const fieldKeys = Object.keys(input.fields);
  const exactKeys =
    fieldKeys.length === provider.connectFields.length &&
    provider.connectFields.every((name) => Object.hasOwn(input.fields, name));
  if (
    !exactKeys ||
    provider.connectFields.some((name) => {
      const val = trimmedFields[name] ?? '';
      if (!val || hasControlCharacter(val)) return true;
      if (MARKETPLACE_PUBLIC_ID_FIELDS.has(name) && !/^[\x21-\x7e]{1,100}$/.test(val)) return true;
      if (MARKETPLACE_NUMERIC_ID_FIELDS.has(name) && !/^[1-9]\d{0,19}$/.test(val)) return true;
      return false;
    })
  ) {
    return buildResult(
      {
        ok: false,
        state: 'invalid_input',
        latencyMs: measureLatency(started, now),
        detailVi: 'Thông tin khóa ứng dụng sàn chưa đầy đủ hoặc sai định dạng. Vui lòng kiểm tra lại.',
        detailEn: 'Marketplace app credentials are missing or have an invalid format. Please check your input.',
      },
      secretValues,
    );
  }

  if (provider.hosts.length > 0 && !provider.hosts.every((h) => MARKETPLACE_HOST_SET.has(h))) {
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs: measureLatency(started, now),
        detailVi: `Không thể kết nối tới ${adapterLabel} do cấu hình tên miền không hợp lệ.`,
        detailEn: `Could not reach ${adapterLabel} because the configured host is not allowlisted.`,
      },
      secretValues,
    );
  }

  const ticket = deps.limiter.take(orgId, userId);
  if (!ticket.allowed) {
    return rateLimitedResult(ticket.retryAfterSeconds, measureLatency(started, now), secretValues);
  }

  const timeoutMs = Math.min(deps.timeoutMs ?? CONNECTOR_PROBE_TIMEOUT_MS, CONNECTOR_PROBE_TIMEOUT_MS);

  // Offline sandbox adapter: verify testConnection + read-only sample orders preview count.
  if (provider.hosts.length === 0) {
    try {
      const outcome = await withProbeTimeout(
        (async () => {
          const state = await provider.testConnection(SANDBOX_MARKETPLACE_SECRET);
          if (state !== 'works') return { state, previewCount: null };
          const page = await provider.listOrders(SANDBOX_MARKETPLACE_SECRET, input.platform, null);
          return { state, previewCount: page.orders.length };
        })(),
        timeoutMs,
      );
      if (outcome.state !== 'works' || outcome.previewCount === null) {
        return mapMarketplaceTestResult(outcome.state, adapterLabel, measureLatency(started, now), secretValues);
      }
      const latencyMs = measureLatency(started, now);
      const previewCount = outcome.previewCount;
      return buildResult(
        {
          ok: true,
          state: 'ok',
          latencyMs,
          detailVi: `Kết nối ${adapterLabel} (${input.platform}) hợp lệ, tìm thấy ${previewCount} đơn hàng mẫu (chưa lưu).`,
          detailEn: `${adapterLabel} (${input.platform}) connection valid, found ${previewCount} sample order(s) (not saved yet).`,
          meta: { previewCount },
        },
        secretValues,
      );
    } catch (error) {
      const latencyMs = measureLatency(started, now);
      if (error instanceof EgressError && error.code === 'timeout') {
        return buildResult(
          {
            ok: false,
            state: 'unreachable',
            latencyMs,
            detailVi: `Hết thời gian chờ phản hồi từ ${adapterLabel} (8 giây). Hãy thử lại sau.`,
            detailEn: `Timed out waiting for ${adapterLabel} (8 seconds). Please try again later.`,
          },
          secretValues,
        );
      }
      if (error instanceof MarketplaceProviderError && error.kind === 'credentials') {
        return mapMarketplaceTestResult('wrong_credentials', adapterLabel, latencyMs, secretValues);
      }
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: `Không kết nối được tới ${adapterLabel} lúc này. Hãy thử lại sau.`,
          detailEn: `Could not reach ${adapterLabel} right now. Please try again later.`,
        },
        secretValues,
      );
    }
  }

  // Online OAuth adapters (Lazada, TikTok Shop, Shopee): validate partner app or seller app-key + consent URL before saving.
  if (provider.partnerApp || provider.authorizeUrl) {
    const publicField = provider.authorizePublicField ?? 'appKey';
    const publicId = provider.partnerApp ? provider.partnerApp.publicId : trimmedFields[publicField];
    if (!publicId || !/^[\x21-\x7e]{1,100}$/.test(publicId)) {
      return buildResult(
        {
          ok: false,
          state: 'invalid_input',
          latencyMs: measureLatency(started, now),
          detailVi: 'Mã ứng dụng (App Key / Partner ID) không hợp lệ. Vui lòng kiểm tra lại.',
          detailEn: 'App Key / Partner ID is invalid. Please check your input.',
        },
        secretValues,
      );
    }
    if (provider.authorizeUrl) {
      try {
        const consentUrl = new URL(
          provider.authorizeUrl({
            appKey: publicId,
            redirectUri: 'https://probe.invalid/callback',
            state: 'probe-state',
          }),
        );
        if (consentUrl.protocol !== 'https:' || consentUrl.username !== '' || consentUrl.password !== '') {
          throw new Error('invalid consent URL');
        }
      } catch {
        return buildResult(
          {
            ok: false,
            state: 'invalid_input',
            latencyMs: measureLatency(started, now),
            detailVi: 'Không tạo được địa chỉ cấp quyền OAuth hợp lệ từ thông tin ứng dụng đã nhập.',
            detailEn: 'Could not build a valid OAuth consent URL from the provided app credentials.',
          },
          secretValues,
        );
      }
    }
    const latencyMs = measureLatency(started, now);
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi: provider.partnerApp
          ? `Ứng dụng đối tác ${adapterLabel} đã sẵn sàng. Hãy lưu kết nối rồi bấm Cấp quyền trên sàn.`
          : `Thông tin khóa ứng dụng ${adapterLabel} hợp lệ (chưa lưu). Hãy lưu kết nối rồi bấm Cấp quyền trên sàn.`,
        detailEn: provider.partnerApp
          ? `${adapterLabel} partner app is ready. Save the connection, then click Authorize on the platform.`
          : `${adapterLabel} app credentials format is valid (not saved yet). Save the connection, then click Authorize on the platform.`,
        meta: { accountLabel: publicId },
      },
      secretValues,
    );
  }

  // Fallback for direct-credential online marketplace adapters without OAuth.
  try {
    const state = await withProbeTimeout(provider.testConnection(JSON.stringify(trimmedFields)), timeoutMs);
    const latencyMs = measureLatency(started, now);
    if (state !== 'works') {
      return mapMarketplaceTestResult(state, adapterLabel, latencyMs, secretValues);
    }
    return buildResult(
      {
        ok: true,
        state: 'ok',
        latencyMs,
        detailVi: `Kết nối ${adapterLabel} (${input.platform}) hợp lệ (chưa lưu).`,
        detailEn: `${adapterLabel} (${input.platform}) connection valid (not saved yet).`,
      },
      secretValues,
    );
  } catch (error) {
    const latencyMs = measureLatency(started, now);
    if (error instanceof EgressError && error.code === 'timeout') {
      return buildResult(
        {
          ok: false,
          state: 'unreachable',
          latencyMs,
          detailVi: `Hết thời gian chờ phản hồi từ ${adapterLabel} (8 giây). Hãy thử lại sau.`,
          detailEn: `Timed out waiting for ${adapterLabel} (8 seconds). Please try again later.`,
        },
        secretValues,
      );
    }
    if (error instanceof MarketplaceProviderError && error.kind === 'credentials') {
      return mapMarketplaceTestResult('wrong_credentials', adapterLabel, latencyMs, secretValues);
    }
    return buildResult(
      {
        ok: false,
        state: 'unreachable',
        latencyMs,
        detailVi: `Không kết nối được tới ${adapterLabel} lúc này. Hãy thử lại sau.`,
        detailEn: `Could not reach ${adapterLabel} right now. Please try again later.`,
      },
      secretValues,
    );
  }
}
