// SPDX-License-Identifier: AGPL-3.0-only
// Open-source Stalwart Mail Server Admin API MailboxProvisioningAdapter for Ludy Mail Phase 2
// (ADR-0071, #13489): strict HTTPS/SSRF validation, explicit opt-in for local docker compose HTTP,
// bounded fetch timeouts via AbortSignal.timeout, response byte cap, URL-encoded path segments,
// idempotent conflict handling, and zero raw credential leakage.
// Note: `adminUrl` is strictly operator-configured (`MAIL_PROVISION_ADMIN_URL`), never tenant-supplied.
import { isPublicAddress } from '@ludy/kernel-runtime';
import {
  ProvisioningError,
  hasControlChars,
  hasWhitespaceOrControl,
  parseProvisioningInput,
  transferArchiveFolderName,
  zAliasInput,
  zCreateMailboxInput,
  zDeleteMailboxInput,
  zMailboxRefInput,
  zProvisionDomainInput,
  zRollbackTransferInput,
  zRotateMailboxPasswordInput,
  zTransferMailboxInput,
  type AliasInput,
  type AliasResult,
  type CreateMailboxInput,
  type CreateMailboxResult,
  type DeleteMailboxInput,
  type DeleteMailboxResult,
  type MailboxProvisioningAdapter,
  type MailboxRefInput,
  type MailboxStatusResult,
  type ProvisionDomainInput,
  type ProvisionDomainResult,
  type RemoveAliasResult,
  type RollbackTransferInput,
  type RotateMailboxPasswordInput,
  type RotateMailboxPasswordResult,
  type TransferMailboxInput,
  type TransferMailboxResult,
} from './types.ts';

export type StalwartAuthConfig =
  | { type: 'bearer'; token: string }
  | { type: 'basic'; username: string; password: string };

export type StalwartFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StalwartProvisioningConfig {
  /** Base URL of the Stalwart Admin API (e.g. MAIL_PROVISION_ADMIN_URL). */
  adminUrl: string;
  /** Sealed operator credentials opened by the caller immediately before constructing the adapter. */
  auth: StalwartAuthConfig;
  /**
   * Explicit opt-in permitting plain `http://` ONLY for allowlisted local docker compose hosts
   * (`localhost`, `127.0.0.1`, `[::1]`, or `localHttpHosts`). Default: `false` (strict HTTPS).
   */
  allowInsecureLocalHttp?: boolean | undefined;
  /** Additional local hostnames permitted when `allowInsecureLocalHttp` is true (default: `['stalwart', 'mailserver']`). */
  localHttpHosts?: readonly string[] | undefined;
  /**
   * Explicit opt-in permitting HTTPS connections to private RFC 1918 / loopback hosts for self-hosted deployments.
   * Cloud metadata endpoints (169.254.0.0/16, fe80::/10, fd00:ec2::254, metadata.google.internal) remain blocked.
   */
  allowPrivateHosts?: boolean | undefined;
  /** Per-request timeout in ms (default 10000, clamped to 100..60000). */
  timeoutMs?: number | undefined;
  /** Maximum response body size in bytes (default 262144 = 256 KiB). */
  maxResponseBytes?: number | undefined;
  /** Injectable fetch implementation for unit testing. */
  fetch?: StalwartFetchFn | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RETRY_AFTER_SECONDS = 3600;
// Stalwart principals do not expose a boolean `enabled` field; suspending/resuming toggles authentication
// and send permissions via `disabledPermissions` addItem/removeItem so unrelated disabled permissions stay intact.
export const STALWART_SUSPEND_PERMISSIONS = [
  'authenticate',
  'imap-authenticate',
  'jmap-authenticate',
  'smtp-send',
] as const;
// Stalwart v0.15+ does not auto-assign the `user` role on POST /api/principal; assign it explicitly so
// newly created mailboxes can authenticate and send/receive mail.
export const STALWART_MAILBOX_DEFAULT_ROLES = ['user'] as const;
const ALWAYS_LOCAL_HTTP_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DEFAULT_DOCKER_HTTP_HOSTS: readonly string[] = ['stalwart', 'mailserver'];
const ALWAYS_BLOCKED_HOSTS: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata',
  'instance-data',
  '0.0.0.0',
  '::',
  '[::]',
]);

function stripBracketsAndTrailingDots(hostname: string): string {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  let end = bare.length;
  while (end > 0 && bare.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return (end === bare.length ? bare : bare.slice(0, end)).toLowerCase();
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isIpLiteral(bareHost: string): boolean {
  return bareHost.includes(':') || parseIpv4Octets(bareHost) !== null;
}

/**
 * Narrow allowlist of private/loopback IP literals permitted ONLY when the operator explicitly sets
 * `allowPrivateHosts: true` (self-hosted internal Stalwart deployment). Unconditionally excludes
 * link-local/cloud metadata (169.254.0.0/16, fe80::/10, fd00:ec2::254), IPv4-mapped IPv6, NAT64,
 * unspecified (0.0.0.0/8, ::), site-local, multicast, and reserved ranges.
 */
function isExplicitSelfHostPrivateIp(bareHost: string): boolean {
  const v4 = parseIpv4Octets(bareHost);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
    return false;
  }
  if (bareHost.includes(':')) {
    if (bareHost === '::1') return true;
    // Only pure ULA (fc00::/7) excluding AWS IMDSv2 fd00:ec2::254 and excluding any dotted-quad mapped suffix.
    if (bareHost === 'fd00:ec2::254' || bareHost.includes('.')) return false;
    const firstSep = bareHost.indexOf(':');
    const firstGroup = firstSep > 0 ? bareHost.slice(0, firstSep) : '';
    if (/^f[cd][0-9a-f]{2}$/.test(firstGroup)) return true;
  }
  return false;
}

/** Validates and normalizes the Stalwart Admin API base URL against HTTPS and SSRF rules. */
export function validateStalwartAdminUrl(
  rawUrl: string,
  options: {
    allowInsecureLocalHttp?: boolean | undefined;
    localHttpHosts?: readonly string[] | undefined;
    allowPrivateHosts?: boolean | undefined;
  } = {},
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 1024 || hasControlChars(rawUrl)) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL is invalid');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL could not be parsed');
  }
  if (parsed.username || parsed.password) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL must not embed credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL must not include query or fragment');
  }
  if (parsed.pathname.includes('//')) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL path must not contain empty segments');
  }
  const bareHost = stripBracketsAndTrailingDots(parsed.hostname);
  if (!bareHost || ALWAYS_BLOCKED_HOSTS.has(bareHost)) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL host is blocked');
  }
  const ipLiteral = isIpLiteral(bareHost);
  if (ipLiteral && !isPublicAddress(bareHost) && !isExplicitSelfHostPrivateIp(bareHost)) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL IP range is blocked');
  }

  if (parsed.protocol === 'https:') {
    const isLocalName = bareHost === 'localhost' || bareHost.endsWith('.localhost');
    const isPrivateTarget = isLocalName || (ipLiteral && !isPublicAddress(bareHost));
    if (!options.allowPrivateHosts && isPrivateTarget) {
      throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL must not target a private host');
    }
  } else if (parsed.protocol === 'http:') {
    if (!options.allowInsecureLocalHttp) {
      throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL must use HTTPS');
    }
    const allowedLocal = new Set<string>(ALWAYS_LOCAL_HTTP_HOSTS);
    for (const host of options.localHttpHosts ?? DEFAULT_DOCKER_HTTP_HOSTS) {
      const normalized = stripBracketsAndTrailingDots(host.trim());
      if (
        normalized.length > 0 &&
        !ALWAYS_BLOCKED_HOSTS.has(normalized) &&
        (!isIpLiteral(normalized) || isExplicitSelfHostPrivateIp(normalized))
      ) {
        allowedLocal.add(normalized);
      }
    }
    if (!allowedLocal.has(bareHost)) {
      throw new ProvisioningError(
        'BAD_REQUEST',
        'stalwart',
        'Insecure HTTP Stalwart admin URL is restricted to allowlisted local hosts',
      );
    }
  } else {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart admin URL must use HTTPS');
  }

  // Normalize pathname by stripping trailing slashes while keeping any reverse-proxy prefix.
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return new URL(`${parsed.origin}${cleanPath}`);
}

function buildAuthHeader(auth: StalwartAuthConfig): { header: string; secrets: string[] } {
  if (auth.type === 'bearer') {
    if (
      typeof auth.token !== 'string' ||
      auth.token.length === 0 ||
      auth.token.length > 4096 ||
      hasWhitespaceOrControl(auth.token)
    ) {
      throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart bearer token is invalid');
    }
    return { header: `Bearer ${auth.token}`, secrets: [auth.token] };
  }
  if (
    typeof auth.username !== 'string' ||
    auth.username.length === 0 ||
    auth.username.length > 256 ||
    hasControlChars(auth.username) ||
    auth.username.includes(':') ||
    typeof auth.password !== 'string' ||
    auth.password.length === 0 ||
    auth.password.length > 4096 ||
    hasControlChars(auth.password)
  ) {
    throw new ProvisioningError('BAD_REQUEST', 'stalwart', 'Stalwart basic credentials are invalid');
  }
  const encoded = Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64');
  return { header: `Basic ${encoded}`, secrets: [auth.password, encoded] };
}

function parseRetryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(Math.trunc(seconds), MAX_RETRY_AFTER_SECONDS) * 1000;
  }
  return undefined;
}

interface StalwartHttpResponse {
  status: number;
  json: unknown;
  retryAfterMs: number | undefined;
}

export class StalwartMailboxProvisioningAdapter implements MailboxProvisioningAdapter {
  readonly provider = 'stalwart' as const;
  private readonly baseUrl: URL;
  private readonly basePathPrefix: string;
  private readonly authHeader: string;
  private readonly secrets: readonly string[];
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly fetchImpl: StalwartFetchFn;

  constructor(config: StalwartProvisioningConfig) {
    this.baseUrl = validateStalwartAdminUrl(config.adminUrl, {
      allowInsecureLocalHttp: config.allowInsecureLocalHttp,
      localHttpHosts: config.localHttpHosts,
      allowPrivateHosts: config.allowPrivateHosts,
    });
    this.basePathPrefix = this.baseUrl.pathname === '/' ? '' : this.baseUrl.pathname;
    const builtAuth = buildAuthHeader(config.auth);
    this.authHeader = builtAuth.header;
    this.secrets = builtAuth.secrets;
    const rawTimeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.timeoutMs = Number.isFinite(rawTimeout) ? Math.max(100, Math.min(60_000, Math.trunc(rawTimeout))) : DEFAULT_TIMEOUT_MS;
    const rawMaxBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxResponseBytes = Number.isFinite(rawMaxBytes)
      ? Math.max(1024, Math.min(4 * 1024 * 1024, Math.trunc(rawMaxBytes)))
      : DEFAULT_MAX_RESPONSE_BYTES;
    this.fetchImpl = config.fetch ?? fetch;
  }

  private buildEndpointUrl(segments: readonly string[]): URL {
    const encoded = segments.map((segment) => {
      if (segment.length === 0 || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
        throw new ProvisioningError('BAD_REQUEST', this.provider, 'Invalid provisioning resource path segment');
      }
      return encodeURIComponent(segment);
    });
    const pathname = `${this.basePathPrefix}/api/${encoded.join('/')}`;
    const url = new URL(pathname, this.baseUrl.origin);
    if (url.origin !== this.baseUrl.origin || !url.pathname.startsWith(`${this.basePathPrefix}/api/`)) {
      throw new ProvisioningError('BAD_REQUEST', this.provider, 'Provisioning endpoint escaped base origin');
    }
    return url;
  }

  private async readBoundedJson(response: Response): Promise<unknown> {
    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProvisioningError('UNREACHABLE', this.provider, 'Provisioning API response exceeded size limit', {
          httpStatus: response.status,
        });
      }
    }

    let bytes: Uint8Array;
    const reader = response.body?.getReader();
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (total + value.byteLength > this.maxResponseBytes) {
            throw new ProvisioningError('UNREACHABLE', this.provider, 'Provisioning API response exceeded size limit', {
              httpStatus: response.status,
            });
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      bytes = Buffer.concat(chunks, total);
    } else {
      const buf = new Uint8Array(await response.arrayBuffer());
      if (buf.byteLength > this.maxResponseBytes) {
        throw new ProvisioningError('UNREACHABLE', this.provider, 'Provisioning API response exceeded size limit', {
          httpStatus: response.status,
        });
      }
      bytes = buf;
    }

    if (bytes.byteLength === 0) return null;
    try {
      return JSON.parse(new TextDecoder('utf-8').decode(bytes)) as unknown;
    } catch {
      return null;
    }
  }

  private async request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    segments: readonly string[],
    body?: unknown,
    extraSecrets: readonly string[] = [],
  ): Promise<StalwartHttpResponse> {
    const url = this.buildEndpointUrl(segments);
    const allSecrets = extraSecrets.length > 0 ? [...this.secrets, ...extraSecrets] : this.secrets;
    let response: Response;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: {
          authorization: this.authHeader,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ProvisioningError(
        'UNREACHABLE',
        this.provider,
        isTimeout ? 'Stalwart admin API request timed out' : 'Stalwart admin API is unreachable',
        { secrets: allSecrets },
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Stalwart admin API redirect rejected', {
        httpStatus: response.status,
        secrets: allSecrets,
      });
    }

    const retryAfterMs = parseRetryAfterMs(response);

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProvisioningError('AUTH_FAILED', this.provider, 'Stalwart admin API authentication failed', {
        httpStatus: response.status,
        secrets: allSecrets,
      });
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProvisioningError('RATE_LIMITED', this.provider, 'Stalwart admin API rate limited', {
        httpStatus: response.status,
        retryAfterMs,
        secrets: allSecrets,
      });
    }
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Stalwart admin API returned upstream error', {
        httpStatus: response.status,
        secrets: allSecrets,
      });
    }
    if (response.status === 400 || response.status === 422) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProvisioningError('BAD_REQUEST', this.provider, 'Stalwart admin API rejected request payload', {
        httpStatus: response.status,
        secrets: allSecrets,
      });
    }

    let json: unknown;
    try {
      json = await this.readBoundedJson(response);
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ProvisioningError(
        'UNREACHABLE',
        this.provider,
        isTimeout ? 'Stalwart admin API response timed out' : 'Stalwart admin API response stream failed',
        { httpStatus: response.status, secrets: allSecrets },
      );
    }

    // Stalwart management endpoints (e.g. v0.15.4) can return JSON `{ error: "fieldAlreadyExists" | "notFound" | ... }`
    // with HTTP 200. Normalize embedded JSON errors before callers treat a 2xx response as success.
    if (response.status >= 200 && response.status < 300) {
      const apiError = this.extractApiErrorCode(json);
      if (apiError !== null) {
        if (
          apiError === 'fieldalreadyexists' ||
          apiError === 'alreadyexists' ||
          apiError === 'duplicate' ||
          apiError === 'conflict'
        ) {
          return { status: 409, json, retryAfterMs };
        }
        if (apiError === 'notfound') {
          return { status: 404, json, retryAfterMs };
        }
        if (apiError === 'unauthorized' || apiError === 'unauthenticated' || apiError === 'forbidden') {
          throw new ProvisioningError('AUTH_FAILED', this.provider, 'Stalwart admin API authentication failed', {
            httpStatus: response.status,
            secrets: allSecrets,
          });
        }
        if (apiError === 'toomanyrequests' || apiError === 'ratelimited') {
          throw new ProvisioningError('RATE_LIMITED', this.provider, 'Stalwart admin API rate limit exceeded', {
            httpStatus: response.status,
            retryAfterMs,
            secrets: allSecrets,
          });
        }
        if (
          apiError === 'badrequest' ||
          apiError === 'invalidinput' ||
          apiError === 'validationerror' ||
          apiError === 'invalidparameter' ||
          apiError === 'fieldmissing' ||
          apiError === 'invalidvalue'
        ) {
          throw new ProvisioningError('BAD_REQUEST', this.provider, 'Stalwart admin API rejected request payload', {
            httpStatus: response.status,
            secrets: allSecrets,
          });
        }
        throw new ProvisioningError('UNREACHABLE', this.provider, 'Stalwart admin API returned an error response', {
          httpStatus: response.status,
          secrets: allSecrets,
        });
      }
    }

    return { status: response.status, json, retryAfterMs };
  }

  private extractApiErrorCode(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const rawError = (payload as Record<string, unknown>).error;
    if (typeof rawError !== 'string') return null;
    const normalized = rawError.trim().toLowerCase();
    return normalized.length > 0 ? normalized : null;
  }

  private extractPrincipalRecord(payload: unknown): Record<string, unknown> | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const root = payload as Record<string, unknown>;
    if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
      return root.data as Record<string, unknown>;
    }
    return root;
  }

  private extractPrincipalDisabledPermissions(payload: unknown): string[] {
    const candidate = this.extractPrincipalRecord(payload);
    if (!candidate) return [];
    const rawPerms = candidate.disabledPermissions;
    if (!Array.isArray(rawPerms)) return [];
    return rawPerms
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim().toLowerCase());
  }

  private extractPrincipalEmails(payload: unknown): string[] {
    const candidate = this.extractPrincipalRecord(payload);
    if (!candidate) return [];
    const rawEmails = candidate.emails;
    if (!Array.isArray(rawEmails)) return [];
    return rawEmails
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim().toLowerCase());
  }

  private extractPrincipalId(payload: unknown, fallback: string): string {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fallback;
    const root = payload as Record<string, unknown>;
    const data = root.data;
    if (typeof data === 'string' || typeof data === 'number') return String(data);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const id = (data as Record<string, unknown>).id;
      if (typeof id === 'string' || typeof id === 'number') return String(id);
    }
    if (typeof root.id === 'string' || typeof root.id === 'number') return String(root.id);
    return fallback;
  }

  async provisionDomain(input: ProvisionDomainInput): Promise<ProvisionDomainResult> {
    const parsed = parseProvisioningInput(zProvisionDomainInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const res = await this.request('POST', ['principal'], {
      type: 'domain',
      name: parsed.domain,
      ...(parsed.description ? { description: parsed.description } : {}),
      ...(parsed.defaultQuotaBytes !== undefined ? { quota: parsed.defaultQuotaBytes } : {}),
    });
    if (res.status === 409) {
      if (!idempotent) {
        throw new ProvisioningError('DOMAIN_ALREADY_EXISTS', this.provider, `Domain ${parsed.domain} already exists`, {
          httpStatus: 409,
        });
      }
      return {
        provider: this.provider,
        domain: parsed.domain,
        status: 'already_exists',
        operatorManaged: false,
      };
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while provisioning domain', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      domain: parsed.domain,
      status: 'provisioned',
      operatorManaged: false,
    };
  }

  async createMailbox(input: CreateMailboxInput): Promise<CreateMailboxResult> {
    const parsed = parseProvisioningInput(zCreateMailboxInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const address = `${parsed.localPart}@${parsed.domain}`;
    const extraSecrets = parsed.initialPassword ? [parsed.initialPassword] : [];
    const res = await this.request(
      'POST',
      ['principal'],
      {
        type: 'individual',
        name: address,
        emails: [address],
        roles: [...STALWART_MAILBOX_DEFAULT_ROLES],
        ...(parsed.displayName ? { description: parsed.displayName } : {}),
        ...(parsed.quotaBytes !== undefined ? { quota: parsed.quotaBytes } : {}),
        ...(parsed.initialPassword ? { secrets: [parsed.initialPassword] } : {}),
      },
      extraSecrets,
    );
    if (res.status === 409) {
      // Distinguish idempotent retry of an existing mailbox principal from a cross-mailbox alias conflict.
      // Verify the returned principal's primary `name` equals `address` because Stalwart may also resolve aliases.
      if (idempotent) {
        const inspect = await this.request('GET', ['principal', address], undefined, extraSecrets);
        if (inspect.status >= 200 && inspect.status < 300) {
          const rec = this.extractPrincipalRecord(inspect.json);
          const principalType = typeof rec?.type === 'string' ? rec.type.toLowerCase() : null;
          const principalName = typeof rec?.name === 'string' ? rec.name.trim().toLowerCase() : null;
          if ((principalType === null || principalType === 'individual') && principalName === address) {
            return {
              provider: this.provider,
              address,
              localPart: parsed.localPart,
              domain: parsed.domain,
              externalId: this.extractPrincipalId(inspect.json, address),
              status: 'already_exists',
              quotaBytes: parsed.quotaBytes ?? null,
              operatorManaged: false,
            };
          }
        }
      }
      throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Mailbox ${address} already exists`, {
        httpStatus: 409,
        secrets: extraSecrets,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while creating mailbox', {
        httpStatus: res.status,
        secrets: extraSecrets,
      });
    }
    return {
      provider: this.provider,
      address,
      localPart: parsed.localPart,
      domain: parsed.domain,
      externalId: this.extractPrincipalId(res.json, address),
      status: 'active',
      quotaBytes: parsed.quotaBytes ?? null,
      operatorManaged: false,
    };
  }

  async addAlias(input: AliasInput): Promise<AliasResult> {
    const parsed = parseProvisioningInput(zAliasInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const res = await this.request('PATCH', ['principal', parsed.mailboxAddress], [
      { action: 'addItem', field: 'emails', value: parsed.aliasAddress },
    ]);
    if (res.status === 404) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.mailboxAddress} not found`, {
        httpStatus: 404,
      });
    }
    if (res.status === 409) {
      // Distinguish idempotent retry (alias already attached to this exact mailbox) from conflict with another principal.
      if (idempotent) {
        const inspect = await this.request('GET', ['principal', parsed.mailboxAddress]);
        if (inspect.status >= 200 && inspect.status < 300) {
          const emails = this.extractPrincipalEmails(inspect.json);
          if (emails.includes(parsed.aliasAddress)) {
            return {
              provider: this.provider,
              mailboxAddress: parsed.mailboxAddress,
              aliasAddress: parsed.aliasAddress,
              status: 'already_exists',
              operatorManaged: false,
            };
          }
        }
      }
      throw new ProvisioningError('MAILBOX_ALREADY_EXISTS', this.provider, `Alias ${parsed.aliasAddress} is already in use`, {
        httpStatus: 409,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while adding alias', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'added',
      operatorManaged: false,
    };
  }

  async removeAlias(input: AliasInput): Promise<RemoveAliasResult> {
    const parsed = parseProvisioningInput(zAliasInput, input, this.provider);
    const res = await this.request('PATCH', ['principal', parsed.mailboxAddress], [
      { action: 'removeItem', field: 'emails', value: parsed.aliasAddress },
    ]);
    if (res.status === 404) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.mailboxAddress} not found`, {
        httpStatus: 404,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while removing alias', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      mailboxAddress: parsed.mailboxAddress,
      aliasAddress: parsed.aliasAddress,
      status: 'removed',
      operatorManaged: false,
    };
  }

  async suspendMailbox(input: MailboxRefInput): Promise<MailboxStatusResult> {
    const parsed = parseProvisioningInput(zMailboxRefInput, input, this.provider);
    const res = await this.request(
      'PATCH',
      ['principal', parsed.address],
      STALWART_SUSPEND_PERMISSIONS.map((value) => ({
        action: 'addItem',
        field: 'disabledPermissions',
        value,
      })),
    );
    if (res.status === 404) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`, {
        httpStatus: 404,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while suspending mailbox', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      address: parsed.address,
      status: 'suspended',
      operatorManaged: false,
    };
  }

  async resumeMailbox(input: MailboxRefInput): Promise<MailboxStatusResult> {
    const parsed = parseProvisioningInput(zMailboxRefInput, input, this.provider);
    const res = await this.request(
      'PATCH',
      ['principal', parsed.address],
      STALWART_SUSPEND_PERMISSIONS.map((value) => ({
        action: 'removeItem',
        field: 'disabledPermissions',
        value,
      })),
    );
    if (res.status === 404) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`, {
        httpStatus: 404,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while resuming mailbox', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      address: parsed.address,
      status: 'active',
      operatorManaged: false,
    };
  }

  async rotatePassword(input: RotateMailboxPasswordInput): Promise<RotateMailboxPasswordResult> {
    const parsed = parseProvisioningInput(zRotateMailboxPasswordInput, input, this.provider);
    const extraSecrets = [parsed.newPassword];
    const res = await this.request(
      'PATCH',
      ['principal', parsed.address],
      [{ action: 'set', field: 'secrets', value: [parsed.newPassword] }],
      extraSecrets,
    );
    if (res.status === 404) {
      throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`, {
        httpStatus: 404,
        secrets: extraSecrets,
      });
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while rotating mailbox credentials', {
        httpStatus: res.status,
        secrets: extraSecrets,
      });
    }
    return {
      provider: this.provider,
      address: parsed.address,
      status: 'rotated',
      operatorManaged: false,
    };
  }

  async deleteMailbox(input: DeleteMailboxInput): Promise<DeleteMailboxResult> {
    const parsed = parseProvisioningInput(zDeleteMailboxInput, input, this.provider);
    const idempotent = parsed.idempotent ?? true;
    const res = await this.request('DELETE', ['principal', parsed.address]);
    if (res.status === 404) {
      if (!idempotent) {
        throw new ProvisioningError('MAILBOX_NOT_FOUND', this.provider, `Mailbox ${parsed.address} not found`, {
          httpStatus: 404,
        });
      }
      return {
        provider: this.provider,
        address: parsed.address,
        status: 'not_found',
        operatorManaged: false,
      };
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while deleting mailbox', {
        httpStatus: res.status,
      });
    }
    return {
      provider: this.provider,
      address: parsed.address,
      status: 'deleted',
      operatorManaged: false,
    };
  }

  async transferMailbox(input: TransferMailboxInput): Promise<TransferMailboxResult> {
    const parsed = parseProvisioningInput(zTransferMailboxInput, input, this.provider);
    const mode = parsed.mode ?? 'alias_and_suspend';
    const suspendSource = parsed.suspendSource ?? mode !== 'archive_copy';
    const addSourceAsAlias = parsed.addSourceAsAlias ?? mode !== 'archive_copy';
    if (mode !== 'alias_and_suspend' || (!suspendSource && !addSourceAsAlias)) {
      throw new ProvisioningError(
        'BAD_REQUEST',
        this.provider,
        'Stalwart Admin API adapter only supports alias_and_suspend transfers; archive_copy and reassign_owner must be handled outside the Admin API',
      );
    }

    const sourceLookup = await this.request('GET', ['principal', parsed.sourceAddress]);
    if (sourceLookup.status === 404) {
      throw new ProvisioningError(
        'MAILBOX_NOT_FOUND',
        this.provider,
        `Source mailbox ${parsed.sourceAddress} not found`,
        { httpStatus: 404 },
      );
    }
    if (sourceLookup.status < 200 || sourceLookup.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while checking source mailbox', {
        httpStatus: sourceLookup.status,
      });
    }

    const targetLookup = await this.request('GET', ['principal', parsed.targetAddress]);
    if (targetLookup.status === 404) {
      throw new ProvisioningError(
        'MAILBOX_NOT_FOUND',
        this.provider,
        `Target mailbox ${parsed.targetAddress} not found`,
        { httpStatus: 404 },
      );
    }
    if (targetLookup.status < 200 || targetLookup.status >= 300) {
      throw new ProvisioningError('UNREACHABLE', this.provider, 'Unexpected Stalwart response while checking target mailbox', {
        httpStatus: targetLookup.status,
      });
    }

    const archiveFolderName = transferArchiveFolderName(parsed.sourceAddress);

    const priorDisabled = new Set(this.extractPrincipalDisabledPermissions(sourceLookup.json));
    const wasAlreadySuspended = STALWART_SUSPEND_PERMISSIONS.every((perm) => priorDisabled.has(perm.toLowerCase()));

    let sourceSuspended = false;
    if (suspendSource) {
      await this.suspendMailbox({ address: parsed.sourceAddress });
      sourceSuspended = true;
    }

    let aliasAdded = false;
    if (addSourceAsAlias) {
      // Detach the departing address from the suspended principal before binding it as a delivery alias on target.
      const sourceEmails = this.extractPrincipalEmails(sourceLookup.json);
      let detachedSource = false;
      try {
        if (sourceEmails.includes(parsed.sourceAddress)) {
          const detachRes = await this.request('PATCH', ['principal', parsed.sourceAddress], [
            { action: 'removeItem', field: 'emails', value: parsed.sourceAddress },
          ]);
          if (detachRes.status < 200 || detachRes.status >= 300) {
            throw new ProvisioningError(
              'UNREACHABLE',
              this.provider,
              'Unexpected Stalwart response while detaching source address during transfer',
              { httpStatus: detachRes.status },
            );
          }
          detachedSource = true;
        }
        await this.addAlias({
          mailboxAddress: parsed.targetAddress,
          aliasAddress: parsed.sourceAddress,
          idempotent: true,
        });
      } catch (error) {
        if (detachedSource) {
          // Best-effort rollback so a mid-flight failure does not leave sourceAddress unrouted.
          await this.request('PATCH', ['principal', parsed.sourceAddress], [
            { action: 'addItem', field: 'emails', value: parsed.sourceAddress },
          ]).catch(() => undefined);
        }
        if (sourceSuspended && !wasAlreadySuspended) {
          // Resume source if this call suspended it so DB (still active) and Stalwart stay aligned (#13566).
          await this.resumeMailbox({
            address: parsed.sourceAddress,
            reason: 'Compensating failed mailbox transfer',
          }).catch(() => undefined);
        }
        throw error;
      }
      aliasAdded = true;
    }

    return {
      provider: this.provider,
      sourceAddress: parsed.sourceAddress,
      targetAddress: parsed.targetAddress,
      mode,
      sourceSuspended,
      aliasAdded,
      archiveFolderName,
      operatorManaged: false,
    };
  }

  async rollbackTransfer(input: RollbackTransferInput): Promise<void> {
    const parsed = parseProvisioningInput(zRollbackTransferInput, input, this.provider);
    // Run every compensation step independently so a failure in removeAlias or email restore never skips resumeMailbox (#13566).
    const failures: string[] = [];
    if (parsed.removeAlias) {
      try {
        await this.removeAlias({
          mailboxAddress: parsed.targetAddress,
          aliasAddress: parsed.sourceAddress,
          idempotent: true,
        });
      } catch (error) {
        failures.push(`removeAlias:${error instanceof ProvisioningError ? error.code : 'FAILED'}`);
      }
    }
    if (parsed.restoreSourceEmail) {
      try {
        const res = await this.request('PATCH', ['principal', parsed.sourceAddress], [
          { action: 'addItem', field: 'emails', value: parsed.sourceAddress },
        ]);
        if (res.status !== 409 && (res.status < 200 || res.status >= 300)) {
          throw new ProvisioningError(
            'UNREACHABLE',
            this.provider,
            'Unexpected Stalwart response while restoring source email during transfer rollback',
            { httpStatus: res.status },
          );
        }
      } catch (error) {
        failures.push(`restoreSourceEmail:${error instanceof ProvisioningError ? error.code : 'FAILED'}`);
      }
    }
    if (parsed.resumeSource) {
      try {
        await this.resumeMailbox({
          address: parsed.sourceAddress,
          reason: 'Compensating failed mailbox transfer commit',
        });
      } catch (error) {
        failures.push(`resumeSource:${error instanceof ProvisioningError ? error.code : 'FAILED'}`);
      }
    }
    if (failures.length > 0) {
      throw new ProvisioningError(
        'UNREACHABLE',
        this.provider,
        `Transfer rollback had partial failures (${failures.join(', ')})`,
      );
    }
  }
}

export function createStalwartProvisioningAdapter(
  config: StalwartProvisioningConfig,
): StalwartMailboxProvisioningAdapter {
  return new StalwartMailboxProvisioningAdapter(config);
}
