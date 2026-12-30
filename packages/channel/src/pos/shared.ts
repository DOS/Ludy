// SPDX-License-Identifier: AGPL-3.0-only
// Shared SSRF guardrails, lossless JSON money parsing (exact BigInt decimals, zero JS float math),
// bounded streaming reads, timeout/redirect enforcement, and secret scrubbing for Vietnamese SME
// read-only POS Open API connectors (KiotViet, Sapo, Haravan; Refs #13903).
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { requestSignal, type Fetch } from '../oauth.ts';

export const POS_PLATFORMS = ['kiotviet', 'sapo', 'haravan'] as const;
export type PosPlatform = (typeof POS_PLATFORMS)[number];

export const POS_PROVIDER_IDS = ['pos_kiotviet', 'pos_sapo', 'pos_haravan'] as const;
export type PosProviderId = (typeof POS_PROVIDER_IDS)[number];

export const POS_PLATFORM_TO_PROVIDER: Readonly<Record<PosPlatform, PosProviderId>> = Object.freeze({
  kiotviet: 'pos_kiotviet',
  sapo: 'pos_sapo',
  haravan: 'pos_haravan',
});

export const POS_PROVIDER_TO_PLATFORM: Readonly<Record<PosProviderId, PosPlatform>> = Object.freeze({
  pos_kiotviet: 'kiotviet',
  pos_sapo: 'sapo',
  pos_haravan: 'haravan',
});

export const POS_PLATFORM_LABELS: Readonly<Record<PosPlatform, string>> = Object.freeze({
  kiotviet: 'KiotViet',
  sapo: 'Sapo',
  haravan: 'Haravan',
});

export const KIOTVIET_API_HOST = 'public.kiotapi.com';
export const KIOTVIET_AUTH_HOST = 'id.kiotviet.vn';
export const KIOTVIET_DEFAULT_API_BASE_URL = `https://${KIOTVIET_API_HOST}`;
export const KIOTVIET_DEFAULT_AUTH_TOKEN_URL = `https://${KIOTVIET_AUTH_HOST}/connect/token`;
export const KIOTVIET_READ_ONLY_SCOPE = 'PublicApi.Access';

export const SAPO_DOMAIN_SUFFIX = '.mysapo.net';

export const HARAVAN_API_HOST = 'apis.haravan.com';
export const HARAVAN_DEFAULT_API_BASE_URL = `https://${HARAVAN_API_HOST}`;

export const DEFAULT_POS_PAGE_SIZE = 50;
export const MAX_POS_PAGE_SIZE = 100;
export const DEFAULT_POS_MAX_PAGES = 20;
export const MAX_POS_MAX_PAGES = 100;
export const DEFAULT_POS_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_POS_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_POS_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_POS_RESPONSE_BYTES_HARD_CAP = 15 * 1024 * 1024;

const RETAILER_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const SAPO_SUBDOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DECIMAL_INPUT_RE = /^(-)?(\d+)(?:\.(\d+))?$/;
const SCI_INPUT_RE = /^(-)?(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;
const PLAIN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/;
const PERIOD_YM_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

export function isPosPlatform(value: string): value is PosPlatform {
  return (POS_PLATFORMS as readonly string[]).includes(value);
}

export function isPosProviderId(value: string): value is PosProviderId {
  return (POS_PROVIDER_IDS as readonly string[]).includes(value);
}

export type PosConnectorErrorCode =
  | 'POS_INVALID_URL'
  | 'POS_INVALID_SCOPE'
  | 'POS_INVALID_PERIOD'
  | 'POS_INSECURE_URL'
  | 'POS_HOST_NOT_ALLOWED'
  | 'POS_SSRF_BLOCKED'
  | 'POS_REDIRECT_BLOCKED'
  | 'POS_WRITE_METHOD_FORBIDDEN'
  | 'POS_AUTH_FAILED'
  | 'POS_REQUEST_TIMEOUT'
  | 'POS_RESPONSE_TOO_LARGE'
  | 'POS_REQUEST_REJECTED'
  | 'POS_UPSTREAM_ERROR'
  | 'POS_INVALID_RESPONSE'
  | 'POS_INVALID_MONEY'
  | 'POS_INVALID_CREDENTIALS'
  | 'POS_UNSUPPORTED_PLATFORM';

export class PosConnectorError extends Error {
  readonly code: PosConnectorErrorCode;
  readonly status: number;
  readonly platform: PosPlatform | undefined;
  readonly retryable: boolean;

  constructor(
    code: PosConnectorErrorCode,
    message: string,
    options: {
      readonly status?: number;
      readonly platform?: PosPlatform;
      readonly retryable?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'PosConnectorError';
    this.code = code;
    this.status = options.status ?? 502;
    this.platform = options.platform;
    this.retryable = options.retryable ?? false;
  }
}

export interface PosTenantPeriodScope {
  readonly orgId: string;
  readonly periodYm: string;
}

export interface KiotVietCredentials {
  readonly platform: 'kiotviet';
  readonly retailer: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly accessToken?: string;
  readonly apiBaseUrl?: string;
  readonly authTokenUrl?: string;
}

export interface SapoCredentials {
  readonly platform: 'sapo';
  readonly storeDomain: string;
  readonly accessToken?: string;
  readonly apiKey?: string;
  readonly apiSecret?: string;
  readonly apiBaseUrl?: string;
}

export interface HaravanCredentials {
  readonly platform: 'haravan';
  readonly accessToken: string;
  readonly shopId?: string;
  readonly shopName?: string;
  readonly apiBaseUrl?: string;
}

export type PosCredentials = KiotVietCredentials | SapoCredentials | HaravanCredentials;

export interface PosUrlValidationOptions {
  readonly purpose?: 'api' | 'oauth';
  readonly expectedSapoDomain?: string;
}

export interface PosNormalizedOrderRow {
  readonly orderId: string;
  readonly orderDate: string;
  readonly status: string;
  readonly grossRevenue: string;
  readonly returnsAndDiscounts: string;
  readonly netRevenue: string;
  readonly platformFees: string;
  readonly shippingFees: string;
  readonly netPayout: string;
  readonly codAmount: string;
  readonly customerPaidAmount?: string;
  readonly paymentMethod?: string;
  readonly invoiceNumber?: string;
}

export interface PosSyncInput {
  readonly scope: PosTenantPeriodScope;
  readonly credentials: PosCredentials;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly currencyCode?: string;
  readonly outOfPeriodPolicy?: 'allow' | 'reject';
  readonly sourceDocumentId?: string;
  readonly syncedAt?: string;
}

export interface PosSyncResult {
  readonly orgId: string;
  readonly periodYm: string;
  readonly platform: PosPlatform;
  readonly provider: PosProviderId;
  readonly sourceChannel: 'pos_open_api';
  readonly readOnly: true;
  readonly autoPosted: false;
  readonly pagesFetched: number;
  readonly truncated: boolean;
  readonly skippedOrderCount: number;
  readonly orderCount: number;
  readonly grossRevenue: string;
  readonly returnsAndDiscounts: string;
  readonly netRevenue: string;
  readonly platformFees: string;
  readonly shippingFees: string;
  readonly netPayout: string;
  readonly totalCodAmount: string;
  readonly currencyCode: string;
  readonly sourceDocumentId: string;
  readonly filename: string;
  readonly syncedAt: string;
  readonly orders: readonly PosNormalizedOrderRow[];
  readonly warnings: readonly string[];
}

export type PosConnectionTestState = 'works' | 'wrong_credentials' | 'rate_limited' | 'request_rejected' | 'unreachable' | 'invalid_response';

export interface PosConnectionTestResult {
  readonly state: PosConnectionTestState;
  readonly platform: PosPlatform;
  readonly checkedAt: string;
  readonly errorCode?: PosConnectorErrorCode;
}

export interface PosApiConnector {
  readonly platform: PosPlatform;
  readonly provider: PosProviderId;
  testConnection(credentials: PosCredentials): Promise<PosConnectionTestResult>;
  syncPeriod(input: PosSyncInput): Promise<PosSyncResult>;
}

export interface PosApiConnectorOptions {
  readonly fetchImpl?: Fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly now?: () => Date;
}

export interface ExactDecimal {
  readonly value: bigint;
  readonly scale: number;
}

const ZERO_DECIMAL: ExactDecimal = Object.freeze({ value: 0n, scale: 0 });

function pow10(n: number): bigint {
  let result = 1n;
  for (let i = 0; i < n; i += 1) result *= 10n;
  return result;
}

export function decimalZero(): ExactDecimal {
  return ZERO_DECIMAL;
}

export function decimalAdd(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  if (left.scale === right.scale) return { value: left.value + right.value, scale: left.scale };
  if (left.scale > right.scale) {
    return { value: left.value + right.value * pow10(left.scale - right.scale), scale: left.scale };
  }
  return { value: left.value * pow10(right.scale - left.scale) + right.value, scale: right.scale };
}

export function decimalSub(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  return decimalAdd(left, { value: -right.value, scale: right.scale });
}

export function decimalIsNegative(d: ExactDecimal): boolean {
  return d.value < 0n;
}

/**
 * Expands a decimal or bounded scientific notation string into an exact decimal string
 * without passing through IEEE-754 floating point rounding.
 */
export function expandNumericLexeme(source: string): string | null {
  const trimmed = source.trim();
  if (DECIMAL_INPUT_RE.test(trimmed)) return trimmed;
  const sci = SCI_INPUT_RE.exec(trimmed);
  if (!sci) return null;
  const sign = sci[1] ?? '';
  const intPart = sci[2] ?? '0';
  const fracPart = sci[3] ?? '';
  const exp = Number(sci[4]);
  if (!Number.isInteger(exp) || Math.abs(exp) > 18) return null;
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  if (pointPos <= 0) {
    return `${sign}0.${'0'.repeat(-pointPos)}${digits}`;
  }
  if (pointPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

export function parseExactDecimal(
  raw: unknown,
  fieldName: string,
  platform: PosPlatform,
): ExactDecimal {
  if (raw === undefined || raw === null || raw === '') return ZERO_DECIMAL;
  let text: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new PosConnectorError(
        'POS_INVALID_MONEY',
        `Non-finite numeric value for "${fieldName}" from ${platform}.`,
        { status: 502, platform },
      );
    }
    const expanded = expandNumericLexeme(String(raw));
    if (expanded === null) {
      throw new PosConnectorError(
        'POS_INVALID_MONEY',
        `Unsupported numeric format for "${fieldName}" from ${platform}.`,
        { status: 502, platform },
      );
    }
    text = expanded;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return ZERO_DECIMAL;
    const expanded = expandNumericLexeme(trimmed);
    if (expanded === null) {
      throw new PosConnectorError(
        'POS_INVALID_MONEY',
        `Invalid decimal string for "${fieldName}" from ${platform}.`,
        { status: 502, platform },
      );
    }
    text = expanded;
  } else {
    throw new PosConnectorError(
      'POS_INVALID_MONEY',
      `Unsupported monetary value type for "${fieldName}" from ${platform}.`,
      { status: 502, platform },
    );
  }

  const m = DECIMAL_INPUT_RE.exec(text);
  if (!m) {
    throw new PosConnectorError(
      'POS_INVALID_MONEY',
      `Invalid decimal value for "${fieldName}" from ${platform}.`,
      { status: 502, platform },
    );
  }
  const sign = m[1] === '-' ? -1n : 1n;
  const intPart = m[2] ?? '0';
  const fracPart = m[3] ?? '';
  const magnitude = BigInt(intPart + fracPart);
  return { value: magnitude === 0n ? 0n : sign * magnitude, scale: fracPart.length };
}

/**
 * Formats an exact decimal rounded HALF_UP to 2 decimal places (canonical accounting string).
 */
export function formatExactDecimal2(dec: ExactDecimal): string {
  const negative = dec.value < 0n;
  const abs = negative ? -dec.value : dec.value;
  let scaled: bigint;
  if (dec.scale === 2) {
    scaled = abs;
  } else if (dec.scale < 2) {
    scaled = abs * pow10(2 - dec.scale);
  } else {
    const factor = pow10(dec.scale - 2);
    const quotient = abs / factor;
    const remainder = abs % factor;
    scaled = remainder * 2n >= factor ? quotient + 1n : quotient;
  }
  const whole = scaled / 100n;
  const frac = (scaled % 100n).toString().padStart(2, '0');
  const sign = negative && scaled !== 0n ? '-' : '';
  return `${sign}${whole.toString()}.${frac}`;
}

/**
 * Validates and normalizes a Sapo store hostname strictly to `<single-label>.mysapo.net`.
 */
export function normalizeSapoStoreDomain(rawDomain: string): string {
  const trimmed = rawDomain.trim().toLowerCase();
  if (!trimmed) {
    throw new PosConnectorError(
      'POS_INVALID_CREDENTIALS',
      'Sapo storeDomain must not be empty.',
      { status: 400, platform: 'sapo' },
    );
  }
  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    trimmed.includes(':') ||
    trimmed.includes('%') ||
    trimmed.endsWith('.')
  ) {
    throw new PosConnectorError(
      'POS_HOST_NOT_ALLOWED',
      'Sapo storeDomain must be a bare hostname ending in .mysapo.net without protocol, port, or path.',
      { status: 400, platform: 'sapo' },
    );
  }
  if (!trimmed.endsWith(SAPO_DOMAIN_SUFFIX) || trimmed.length <= SAPO_DOMAIN_SUFFIX.length) {
    throw new PosConnectorError(
      'POS_HOST_NOT_ALLOWED',
      'Sapo storeDomain is not in the *.mysapo.net allowlist.',
      { status: 403, platform: 'sapo' },
    );
  }
  const prefix = trimmed.slice(0, trimmed.length - SAPO_DOMAIN_SUFFIX.length);
  if (!SAPO_SUBDOMAIN_LABEL_RE.test(prefix) || IPV4_LITERAL_RE.test(prefix) || isIP(prefix) !== 0) {
    throw new PosConnectorError(
      'POS_HOST_NOT_ALLOWED',
      'Sapo storeDomain must use a single valid DNS subdomain label ending in .mysapo.net.',
      { status: 403, platform: 'sapo' },
    );
  }
  return trimmed;
}

/**
 * Enforces strict HTTPS SSRF host pinning per POS platform.
 * Rejects non-HTTPS schemes, non-443 ports, embedded credentials, IPv4/IPv6 literals,
 * localhost, trailing dots, path traversal, unsafe percent-encoding, and non-allowlisted hosts.
 */
export function assertAllowedPosApiUrl(
  platform: PosPlatform,
  rawUrl: string,
  options: PosUrlValidationOptions = {},
): URL {
  const purpose = options.purpose ?? 'api';
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new PosConnectorError('POS_INVALID_URL', 'POS request URL must not be empty.', {
      status: 400,
      platform,
    });
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new PosConnectorError('POS_SSRF_BLOCKED', 'POS request URL must not contain control characters.', {
        status: 403,
        platform,
      });
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PosConnectorError('POS_INVALID_URL', 'POS request URL is malformed.', {
      status: 400,
      platform,
    });
  }

  if (parsed.protocol !== 'https:') {
    throw new PosConnectorError(
      'POS_INSECURE_URL',
      `POS API requests for ${platform} must use HTTPS (received "${parsed.protocol}").`,
      { status: 400, platform },
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new PosConnectorError(
      'POS_SSRF_BLOCKED',
      'POS API URL must not embed credentials.',
      { status: 403, platform },
    );
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw new PosConnectorError(
      'POS_SSRF_BLOCKED',
      `POS API requests must use standard HTTPS port 443 (received "${parsed.port}").`,
      { status: 403, platform },
    );
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (
    !host ||
    host.endsWith('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.startsWith('[') ||
    IPV4_LITERAL_RE.test(host) ||
    isIP(host) !== 0 ||
    isIP(bareHost) !== 0
  ) {
    throw new PosConnectorError(
      'POS_SSRF_BLOCKED',
      `POS API host "${host || '(empty)'}" is blocked by SSRF policy.`,
      { status: 403, platform },
    );
  }

  if (platform === 'kiotviet') {
    const expectedHost = purpose === 'oauth' ? KIOTVIET_AUTH_HOST : KIOTVIET_API_HOST;
    if (host !== expectedHost) {
      throw new PosConnectorError(
        'POS_HOST_NOT_ALLOWED',
        `KiotViet ${purpose} host "${host}" is not allowed; expected "${expectedHost}".`,
        { status: 403, platform },
      );
    }
  } else if (platform === 'sapo') {
    if (purpose !== 'api') {
      throw new PosConnectorError(
        'POS_HOST_NOT_ALLOWED',
        'Sapo does not permit an external OAuth endpoint.',
        { status: 403, platform },
      );
    }
    const normalized = normalizeSapoStoreDomain(host);
    if (options.expectedSapoDomain) {
      const expected = normalizeSapoStoreDomain(options.expectedSapoDomain);
      if (normalized !== expected) {
        throw new PosConnectorError(
          'POS_HOST_NOT_ALLOWED',
          `Sapo request host "${normalized}" does not match configured storeDomain "${expected}".`,
          { status: 403, platform },
        );
      }
    }
  } else if (platform === 'haravan') {
    if (purpose !== 'api' || host !== HARAVAN_API_HOST) {
      throw new PosConnectorError(
        'POS_HOST_NOT_ALLOWED',
        `Haravan host "${host}" is not allowed; expected "${HARAVAN_API_HOST}".`,
        { status: 403, platform },
      );
    }
  } else {
    throw new PosConnectorError(
      'POS_UNSUPPORTED_PLATFORM',
      `Unsupported POS platform "${String(platform)}".`,
      { status: 400 },
    );
  }

  const lowerRaw = trimmed.toLowerCase();
  const pathAndQuery = lowerRaw.replace(/^https:\/\/[^/?#]+/, '');
  if (
    pathAndQuery.includes('/..') ||
    pathAndQuery.includes('../') ||
    pathAndQuery.includes('%2e') ||
    pathAndQuery.includes('%5c') ||
    pathAndQuery.includes('%25') ||
    pathAndQuery.includes('\\')
  ) {
    throw new PosConnectorError(
      'POS_SSRF_BLOCKED',
      'POS API URL must not contain path traversal or unsafe encoded sequences.',
      { status: 403, platform },
    );
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    throw new PosConnectorError(
      'POS_SSRF_BLOCKED',
      'POS API URL path contains malformed percent-encoding.',
      { status: 400, platform },
    );
  }
  for (const segment of decodedPath.split('/')) {
    if (segment === '.' || segment === '..' || segment.includes('..') || segment.includes('\\')) {
      throw new PosConnectorError(
        'POS_SSRF_BLOCKED',
        'POS API URL path contains disallowed traversal segment.',
        { status: 403, platform },
      );
    }
  }

  return parsed;
}

/**
 * Guardrail: POS data endpoints are strictly read-only (GET only).
 */
export function assertReadOnlyPosMethod(method: string, platform?: PosPlatform): void {
  const normalized = method.trim().toUpperCase();
  if (normalized !== 'GET') {
    throw new PosConnectorError(
      'POS_WRITE_METHOD_FORBIDDEN',
      `HTTP ${normalized} is forbidden on read-only POS Open API connectors; only GET is permitted.`,
      { status: 403, ...(platform ? { platform } : {}) },
    );
  }
}

/**
 * Scrubs explicit secrets, auth tokens, and sensitive key-value pairs from upstream error messages.
 */
export function scrubPosErrorMessage(
  raw: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  let out = raw.replace(/\s+/g, ' ').trim();
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length < 3 || trimmed === '[REDACTED]') continue;
    out = out.split(trimmed).join('[REDACTED]');
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= 3) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(/(Basic\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(
    /((?:client_secret|access_token|api_key|api_secret|x-sapo-access-token|authorization|cookie|token|secret)["']?\s*[:=]\s*["']?)[^\s,;}"']+/gi,
    '$1[REDACTED]',
  );
  return out.slice(0, 500) || 'POS Open API request failed.';
}

function assertNonEmptySecret(
  value: string | undefined,
  maxLen: number,
  label: string,
  platform: PosPlatform,
  options: { readonly rejectColon?: boolean } = {},
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new PosConnectorError('POS_INVALID_CREDENTIALS', `${label} is invalid.`, { status: 400, platform });
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (options.rejectColon && trimmed[i] === ':')) {
      throw new PosConnectorError('POS_INVALID_CREDENTIALS', `${label} contains disallowed characters.`, {
        status: 400,
        platform,
      });
    }
  }
  return trimmed;
}

/**
 * Validates credentials and their pinned HTTPS URLs before saving or syncing.
 */
export function validatePosCredentials(raw: PosCredentials): PosCredentials {
  if (!raw || typeof raw !== 'object') {
    throw new PosConnectorError('POS_INVALID_CREDENTIALS', 'POS credentials must be an object.', { status: 400 });
  }
  if (raw.platform === 'kiotviet') {
    const retailer = typeof raw.retailer === 'string' ? raw.retailer.trim() : '';
    if (!RETAILER_SLUG_RE.test(retailer)) {
      throw new PosConnectorError(
        'POS_INVALID_CREDENTIALS',
        'KiotViet retailer code must be 2-64 alphanumeric, dash, or underscore characters.',
        { status: 400, platform: 'kiotviet' },
      );
    }
    const clientId = assertNonEmptySecret(raw.clientId, 256, 'KiotViet clientId', 'kiotviet');
    const clientSecret = assertNonEmptySecret(raw.clientSecret, 512, 'KiotViet clientSecret', 'kiotviet');
    const accessToken = assertNonEmptySecret(raw.accessToken, 4096, 'KiotViet accessToken', 'kiotviet');
    if (!accessToken && !(clientId && clientSecret)) {
      throw new PosConnectorError(
        'POS_INVALID_CREDENTIALS',
        'KiotViet requires either accessToken or both clientId and clientSecret.',
        { status: 400, platform: 'kiotviet' },
      );
    }
    const apiBaseUrl = raw.apiBaseUrl?.trim();
    if (apiBaseUrl) {
      assertAllowedPosApiUrl('kiotviet', apiBaseUrl, { purpose: 'api' });
    }
    const authTokenUrl = raw.authTokenUrl?.trim();
    if (authTokenUrl) {
      const authUrl = assertAllowedPosApiUrl('kiotviet', authTokenUrl, { purpose: 'oauth' });
      if (authUrl.pathname !== '/connect/token' || authUrl.search !== '' || authUrl.hash !== '') {
        throw new PosConnectorError(
          'POS_HOST_NOT_ALLOWED',
          'KiotViet authTokenUrl must be exactly https://id.kiotviet.vn/connect/token without query or fragment.',
          { status: 403, platform: 'kiotviet' },
        );
      }
    }
    return {
      platform: 'kiotviet',
      retailer,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(clientSecret !== undefined ? { clientSecret } : {}),
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      ...(authTokenUrl ? { authTokenUrl } : {}),
    };
  }

  if (raw.platform === 'sapo') {
    const storeDomain = normalizeSapoStoreDomain(typeof raw.storeDomain === 'string' ? raw.storeDomain : '');
    const accessToken = assertNonEmptySecret(raw.accessToken, 4096, 'Sapo accessToken', 'sapo');
    const apiKey = assertNonEmptySecret(raw.apiKey, 256, 'Sapo apiKey', 'sapo', { rejectColon: true });
    const apiSecret = assertNonEmptySecret(raw.apiSecret, 512, 'Sapo apiSecret', 'sapo');
    if (!accessToken && !(apiKey && apiSecret)) {
      throw new PosConnectorError(
        'POS_INVALID_CREDENTIALS',
        'Sapo requires either accessToken or both apiKey and apiSecret.',
        { status: 400, platform: 'sapo' },
      );
    }
    const apiBaseUrl = raw.apiBaseUrl?.trim();
    if (apiBaseUrl) {
      assertAllowedPosApiUrl('sapo', apiBaseUrl, { purpose: 'api', expectedSapoDomain: storeDomain });
    }
    return {
      platform: 'sapo',
      storeDomain,
      ...(accessToken !== undefined ? { accessToken } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(apiSecret !== undefined ? { apiSecret } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    };
  }

  if (raw.platform === 'haravan') {
    const accessToken = assertNonEmptySecret(raw.accessToken, 4096, 'Haravan accessToken', 'haravan');
    if (!accessToken) {
      throw new PosConnectorError('POS_INVALID_CREDENTIALS', 'Haravan requires accessToken.', {
        status: 400,
        platform: 'haravan',
      });
    }
    const shopId = raw.shopId?.trim();
    const shopName = raw.shopName?.trim();
    const apiBaseUrl = raw.apiBaseUrl?.trim();
    if (apiBaseUrl) {
      assertAllowedPosApiUrl('haravan', apiBaseUrl, { purpose: 'api' });
    }
    return {
      platform: 'haravan',
      accessToken,
      ...(shopId ? { shopId: shopId.slice(0, 64) } : {}),
      ...(shopName ? { shopName: shopName.slice(0, 160) } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    };
  }

  throw new PosConnectorError('POS_UNSUPPORTED_PLATFORM', 'Unsupported POS platform.', { status: 400 });
}

export function assertPosScope(scope: PosTenantPeriodScope): PosTenantPeriodScope {
  const orgId = typeof scope?.orgId === 'string' ? scope.orgId.trim() : '';
  const periodYm = typeof scope?.periodYm === 'string' ? scope.periodYm.trim() : '';
  if (!orgId || orgId.length > 128) {
    throw new PosConnectorError('POS_INVALID_SCOPE', 'POS sync requires a valid orgId.', { status: 400 });
  }
  if (!PERIOD_YM_RE.test(periodYm)) {
    throw new PosConnectorError('POS_INVALID_PERIOD', `Invalid accounting periodYm "${periodYm}".`, { status: 400 });
  }
  return { orgId, periodYm };
}

export function normalizeExpectedCurrency(rawCurrency: string | undefined, platform: PosPlatform): string {
  const code = (rawCurrency?.trim() || 'VND').toUpperCase();
  if (!CURRENCY_CODE_RE.test(code)) {
    throw new PosConnectorError(
      'POS_INVALID_MONEY',
      `Invalid expected currency code "${code}" for ${platform}.`,
      { status: 400, platform },
    );
  }
  return code;
}

export function resolvePeriodDateBounds(periodYm: string): {
  readonly startDate: string;
  readonly endDate: string;
  readonly startIsoUtc7: string;
  readonly endIsoUtc7: string;
} {
  const match = PERIOD_YM_RE.exec(periodYm);
  if (!match) {
    throw new PosConnectorError('POS_INVALID_PERIOD', `Invalid accounting periodYm "${periodYm}".`, { status: 400 });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const startDate = `${year}-${pad2(month)}-01`;
  const endDate = `${year}-${pad2(month)}-${pad2(lastDay)}`;
  return {
    startDate,
    endDate,
    startIsoUtc7: `${startDate}T00:00:00.000+07:00`,
    endIsoUtc7: `${endDate}T23:59:59.999+07:00`,
  };
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return (
    candidate.getUTCFullYear() === year &&
    candidate.getUTCMonth() === month - 1 &&
    candidate.getUTCDate() === day
  );
}

/**
 * Normalizes API timestamps to Vietnam business date (UTC+7, YYYY-MM-DD).
 */
export function normalizePosDateToUtc7(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const plainMatch = PLAIN_DATE_RE.exec(trimmed);
  if (plainMatch) {
    const year = Number(plainMatch[1]);
    const month = Number(plainMatch[2]);
    const day = Number(plainMatch[3]);
    return isValidCalendarDate(year, month, day) ? trimmed : null;
  }

  const datePrefixMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (datePrefixMatch) {
    const year = Number(datePrefixMatch[1]);
    const month = Number(datePrefixMatch[2]);
    const day = Number(datePrefixMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return null;
  }

  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const normalizedIso =
    !hasExplicitTz && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}+07:00`
      : trimmed;

  const epochMs = Date.parse(normalizedIso);
  if (!Number.isFinite(epochMs)) return null;

  const utc7 = new Date(epochMs + 7 * 60 * 60 * 1000);
  const year = utc7.getUTCFullYear();
  const month = String(utc7.getUTCMonth() + 1).padStart(2, '0');
  const day = String(utc7.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clampBoundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function buildPosSourceDocumentId(
  platform: PosPlatform,
  scope: PosTenantPeriodScope,
  explicit?: string,
): string {
  if (explicit?.trim()) return explicit.trim().slice(0, 120);
  const digest = createHash('sha256')
    .update(`${scope.orgId}:${scope.periodYm}:${platform}:pos_open_api`)
    .digest('hex')
    .slice(0, 16);
  return `pos-api-${platform}-${scope.periodYm}-${digest}`;
}

export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  platform: PosPlatform,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new PosConnectorError(
        'POS_RESPONSE_TOO_LARGE',
        `POS API response exceeded ${maxBytes} bytes limit.`,
        { status: 502, platform },
      );
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PosConnectorError(
        'POS_RESPONSE_TOO_LARGE',
        `POS API response exceeded ${maxBytes} bytes limit.`,
        { status: 502, platform },
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PosConnectorError(
        'POS_RESPONSE_TOO_LARGE',
        `POS API response exceeded ${maxBytes} bytes limit.`,
        { status: 502, platform },
      );
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString('utf8');
}

const POS_MONETARY_FIELD_KEYS = new Set<string>([
  'discount',
  'returnTotal',
  'refundAmount',
  'total',
  'subTotal',
  'shippingFee',
  'price',
  'platformFee',
  'serviceFee',
  'totalPayment',
  'priceCod',
  'priceCodPayment',
  'codAmount',
  'amount',
  'total_discounts',
  'refund_amount',
  'total_shipping_price',
  'total_tax',
  'total_line_items_price',
  'total_price',
  'total_outstanding',
  'seller_shipping_fee',
  'shipping_fee_seller',
  'platform_fee',
  'payment_gateway_fee',
  'service_fee',
  'total_fee',
  'net_payout',
  'cod_amount',
]);

/**
 * Parses a POS JSON response while preserving raw numeric lexemes on monetary fields
 * so large integers (> Number.MAX_SAFE_INTEGER) and high-precision decimals never round
 * through IEEE-754. Keeps root `payload.total` numeric for KiotViet pagination metadata.
 */
export function parsePosResponseJson(rawText: string): unknown {
  const pendingTotals: Array<{ holder: Record<string, unknown>; lexeme: string }> = [];
  const reviver = function (this: unknown, key: string, value: unknown, context?: { readonly source?: string }): unknown {
    if (
      typeof value === 'number' &&
      typeof context?.source === 'string' &&
      POS_MONETARY_FIELD_KEYS.has(key)
    ) {
      const expanded = expandNumericLexeme(context.source);
      const lexeme = expanded ?? context.source.trim();
      if (key === 'total') {
        if (isObjectRecord(this)) {
          pendingTotals.push({ holder: this, lexeme });
        }
        return value;
      }
      return lexeme;
    }
    return value;
  };
  const parsed: unknown = JSON.parse(rawText, reviver as unknown as Parameters<typeof JSON.parse>[1]);
  for (const entry of pendingTotals) {
    if (entry.holder !== parsed) {
      entry.holder.total = entry.lexeme;
    }
  }
  return parsed;
}

export function assertOrderCurrencyMatches(
  raw: Record<string, unknown>,
  expectedCurrency: string,
  orderId: string,
  platform: PosPlatform,
): void {
  const candidates = [raw.currency, raw.currencyCode, raw.currency_code];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== 'string') {
      throw new PosConnectorError(
        'POS_INVALID_RESPONSE',
        `${POS_PLATFORM_LABELS[platform]} order "${orderId}" has a non-string currency value.`,
        { status: 502, platform },
      );
    }
    const normalized = candidate.trim().toUpperCase();
    if (!normalized) continue;
    if (normalized !== expectedCurrency) {
      throw new PosConnectorError(
        'POS_INVALID_MONEY',
        `${POS_PLATFORM_LABELS[platform]} order "${orderId}" currency "${normalized}" does not match expected currency "${expectedCurrency}".`,
        { status: 502, platform },
      );
    }
  }
}

function isRedirectFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = `${error.name} ${error.message}`.toLowerCase();
  if (msg.includes('redirect')) return true;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message.toLowerCase().includes('redirect')) return true;
  return false;
}

export async function executePinnedGetJson(params: {
  readonly platform: PosPlatform;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetchImpl: Fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly expectedSapoDomain?: string;
  readonly secretsToScrub: readonly (string | undefined)[];
}): Promise<Record<string, unknown>> {
  const { platform, fetchImpl, timeoutMs, maxResponseBytes, secretsToScrub } = params;
  assertReadOnlyPosMethod('GET', platform);
  const pinnedUrl = assertAllowedPosApiUrl(platform, params.url, {
    purpose: 'api',
    ...(params.expectedSapoDomain ? { expectedSapoDomain: params.expectedSapoDomain } : {}),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  let rawText: string;
  try {
    response = await fetchImpl(pinnedUrl.toString(), {
      method: 'GET',
      headers: {
        accept: 'application/json',
        ...params.headers,
      },
      redirect: 'error',
      signal: requestSignal(controller.signal),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new PosConnectorError(
        'POS_REDIRECT_BLOCKED',
        `POS API redirect (HTTP ${response.status}) was blocked for ${platform}.`,
        { status: 502, platform },
      );
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new PosConnectorError(
        'POS_AUTH_FAILED',
        scrubPosErrorMessage(
          `${POS_PLATFORM_LABELS[platform]} authentication failed (HTTP ${response.status}).`,
          secretsToScrub,
        ),
        { status: 401, platform },
      );
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retryable = response.status >= 500 || response.status === 429;
      const isNonRetryable4xx = !retryable && response.status >= 400 && response.status < 500;
      throw new PosConnectorError(
        isNonRetryable4xx ? 'POS_REQUEST_REJECTED' : 'POS_UPSTREAM_ERROR',
        scrubPosErrorMessage(
          `${POS_PLATFORM_LABELS[platform]} API returned HTTP ${response.status}.`,
          secretsToScrub,
        ),
        { status: retryable ? 502 : response.status, platform, retryable },
      );
    }

    rawText = await readBoundedResponseText(response, maxResponseBytes, platform);
  } catch (error) {
    if (error instanceof PosConnectorError) throw error;
    if (isRedirectFetchError(error)) {
      throw new PosConnectorError(
        'POS_REDIRECT_BLOCKED',
        `POS API redirect was blocked for ${platform}.`,
        { status: 502, platform },
      );
    }
    const isAbort = error instanceof Error && error.name === 'AbortError';
    if (isAbort || controller.signal.aborted) {
      throw new PosConnectorError(
        'POS_REQUEST_TIMEOUT',
        `POS API request for ${platform} timed out after ${timeoutMs}ms.`,
        { status: 504, platform, retryable: true },
      );
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new PosConnectorError(
      'POS_UPSTREAM_ERROR',
      scrubPosErrorMessage(`POS API network error (${platform}): ${rawMsg}`, secretsToScrub),
      { status: 502, platform, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  let parsed: unknown;
  try {
    parsed = parsePosResponseJson(rawText);
  } catch {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      `${POS_PLATFORM_LABELS[platform]} API returned malformed JSON.`,
      { status: 502, platform },
    );
  }

  if (!isObjectRecord(parsed)) {
    throw new PosConnectorError(
      'POS_INVALID_RESPONSE',
      `${POS_PLATFORM_LABELS[platform]} API response root must be a JSON object.`,
      { status: 502, platform },
    );
  }

  return parsed;
}

export function mapErrorToTestState(error: unknown): {
  readonly state: PosConnectionTestState;
  readonly errorCode: PosConnectorErrorCode | undefined;
} {
  if (error instanceof PosConnectorError) {
    if (error.code === 'POS_AUTH_FAILED' || error.code === 'POS_INVALID_CREDENTIALS') {
      return { state: 'wrong_credentials', errorCode: error.code };
    }
    if (error.code === 'POS_INVALID_RESPONSE' || error.code === 'POS_INVALID_MONEY') {
      return { state: 'invalid_response', errorCode: error.code };
    }
    if (error.code === 'POS_UPSTREAM_ERROR' && /\bHTTP 429\b/.test(error.message)) {
      return { state: 'rate_limited', errorCode: error.code };
    }
    if (
      error.code === 'POS_REQUEST_REJECTED' ||
      (error.code === 'POS_UPSTREAM_ERROR' && !error.retryable && error.status >= 400 && error.status < 500)
    ) {
      return { state: 'request_rejected', errorCode: error.code };
    }
    return { state: 'unreachable', errorCode: error.code };
  }
  return { state: 'unreachable', errorCode: undefined };
}

export function finalizePosSyncResult(params: {
  readonly scope: PosTenantPeriodScope;
  readonly platform: PosPlatform;
  readonly pagesFetched: number;
  readonly truncated: boolean;
  readonly skippedOrderCount: number;
  readonly orders: readonly PosNormalizedOrderRow[];
  readonly currencyCode: string;
  readonly sourceDocumentId: string;
  readonly syncedAt: string;
  readonly warnings: string[];
}): PosSyncResult {
  const { scope, platform, pagesFetched, truncated, skippedOrderCount, orders, currencyCode, sourceDocumentId, syncedAt, warnings } = params;

  let totalGross = decimalZero();
  let totalDiscounts = decimalZero();
  let totalNetRevenue = decimalZero();
  let totalPlatformFees = decimalZero();
  let totalShippingFees = decimalZero();
  let totalNetPayout = decimalZero();
  let totalCod = decimalZero();

  for (const order of orders) {
    totalGross = decimalAdd(totalGross, parseExactDecimal(order.grossRevenue, 'grossRevenue', platform));
    totalDiscounts = decimalAdd(totalDiscounts, parseExactDecimal(order.returnsAndDiscounts, 'returnsAndDiscounts', platform));
    totalNetRevenue = decimalAdd(totalNetRevenue, parseExactDecimal(order.netRevenue, 'netRevenue', platform));
    totalPlatformFees = decimalAdd(totalPlatformFees, parseExactDecimal(order.platformFees, 'platformFees', platform));
    totalShippingFees = decimalAdd(totalShippingFees, parseExactDecimal(order.shippingFees, 'shippingFees', platform));
    totalNetPayout = decimalAdd(totalNetPayout, parseExactDecimal(order.netPayout, 'netPayout', platform));
    totalCod = decimalAdd(totalCod, parseExactDecimal(order.codAmount, 'codAmount', platform));
  }

  if (decimalIsNegative(totalDiscounts)) {
    warnings.push(`Net returnsAndDiscounts was negative (${formatExactDecimal2(totalDiscounts)}); clamped to 0.00.`);
    totalDiscounts = decimalZero();
  }
  if (decimalIsNegative(totalPlatformFees)) {
    warnings.push(`Net platformFees was negative (${formatExactDecimal2(totalPlatformFees)}); clamped to 0.00.`);
    totalPlatformFees = decimalZero();
  }
  if (decimalIsNegative(totalShippingFees)) {
    warnings.push(`Net shippingFees was negative (${formatExactDecimal2(totalShippingFees)}); clamped to 0.00.`);
    totalShippingFees = decimalZero();
  }

  return {
    orgId: scope.orgId,
    periodYm: scope.periodYm,
    platform,
    provider: POS_PLATFORM_TO_PROVIDER[platform],
    sourceChannel: 'pos_open_api',
    readOnly: true,
    autoPosted: false,
    pagesFetched,
    truncated,
    skippedOrderCount,
    orderCount: orders.length,
    grossRevenue: formatExactDecimal2(totalGross),
    returnsAndDiscounts: formatExactDecimal2(totalDiscounts),
    netRevenue: formatExactDecimal2(totalNetRevenue),
    platformFees: formatExactDecimal2(totalPlatformFees),
    shippingFees: formatExactDecimal2(totalShippingFees),
    netPayout: formatExactDecimal2(totalNetPayout),
    totalCodAmount: formatExactDecimal2(totalCod),
    currencyCode,
    sourceDocumentId,
    filename: `${platform}-api-${scope.periodYm}.json`,
    syncedAt,
    orders,
    warnings,
  };
}

export function normalizeForStatusMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isCancelledStatusLabel(rawStatus: string): boolean {
  const normalized = normalizeForStatusMatch(rawStatus);
  if (!normalized) return false;
  if (/(?:^|\s)(?:uncancelled|uncanceled|not cancelled|not canceled|unvoided|not voided|chua huy|khong huy)(?:$|\s)/.test(normalized)) {
    return false;
  }
  return /(?:^|\s)(?:da huy|huy|huy don|cancelled|canceled|void|voided|khong giao duoc)(?:$|\s)/.test(normalized);
}

export function isCodPaymentLabel(raw: string): boolean {
  const normalized = normalizeForStatusMatch(raw);
  if (!normalized) return false;
  return /(?:^|[^a-z0-9])(?:cod|cash on delivery|thu ho|thanh toan khi (?:giao|nhan) hang)(?:$|[^a-z0-9])/.test(normalized);
}

export function sumNestedLineAmounts(
  items: unknown,
  fieldNames: readonly string[],
  label: string,
  platform: PosPlatform,
): ExactDecimal {
  if (!Array.isArray(items)) return decimalZero();
  let total = decimalZero();
  for (const item of items) {
    if (!isObjectRecord(item)) continue;
    for (const field of fieldNames) {
      if (item[field] !== undefined && item[field] !== null) {
        total = decimalAdd(total, parseExactDecimal(item[field], label, platform));
        break;
      }
    }
  }
  return total;
}

export function sumRefundAmounts(refunds: unknown, platform: PosPlatform): ExactDecimal {
  if (!Array.isArray(refunds)) return decimalZero();
  let total = decimalZero();
  for (const refund of refunds) {
    if (!isObjectRecord(refund)) continue;
    if (Array.isArray(refund.transactions) && refund.transactions.length > 0) {
      for (const tx of refund.transactions) {
        if (!isObjectRecord(tx)) continue;
        if (typeof tx.status === 'string' && tx.status.trim()) {
          const st = tx.status.trim().toLowerCase();
          if (st !== 'success' && st !== 'succeeded' && st !== 'completed') continue;
        }
        if (typeof tx.kind === 'string' && tx.kind.trim()) {
          if (tx.kind.trim().toLowerCase() !== 'refund') continue;
        }
        if (tx.amount !== undefined && tx.amount !== null) {
          total = decimalAdd(total, parseExactDecimal(tx.amount, 'refund.amount', platform));
        }
      }
    } else if (refund.amount !== undefined && refund.amount !== null) {
      total = decimalAdd(total, parseExactDecimal(refund.amount, 'refund.amount', platform));
    }
  }
  return total;
}

export interface ConnectorBaseConfig {
  readonly fetchImpl: Fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly now: () => Date;
}

export function buildConnectorBaseConfig(options: PosApiConnectorOptions): ConnectorBaseConfig {
  return {
    fetchImpl: options.fetchImpl ?? fetch,
    timeoutMs: clampBoundedInt(options.timeoutMs, DEFAULT_POS_REQUEST_TIMEOUT_MS, 100, MAX_POS_REQUEST_TIMEOUT_MS),
    maxResponseBytes: clampBoundedInt(options.maxResponseBytes, DEFAULT_POS_MAX_RESPONSE_BYTES, 1024, MAX_POS_RESPONSE_BYTES_HARD_CAP),
    now: options.now ?? (() => new Date()),
  };
}
