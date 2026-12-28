// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Vietnamese e-invoice provider pull port (Wave 32-1, #13399).
// Separate from the outbound issuance port (`port.ts`): zero issue, sign, cancel, adjust, or replace methods exist here.
// All HTTP calls must enforce HTTPS on port 443 against exact provider host allowlists, manual redirect handling,
// bounded timeouts, bounded response byte sizes, and bounded pagination.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

export const EINVOICE_PULL_PROVIDERS = [
  'viettel_sinvoice',
  'vnpt_invoice',
  'bkav_ehoadon',
  'easyinvoice',
] as const;
export type EInvoicePullProviderId = (typeof EINVOICE_PULL_PROVIDERS)[number];

export function isEInvoicePullProvider(value: string): value is EInvoicePullProviderId {
  return (EINVOICE_PULL_PROVIDERS as readonly string[]).includes(value);
}

// Strict HTTPS port 443 host allowlists per read-only provider. Exact lowercase hostname match only (no wildcards or suffixes).
export const EINVOICE_PULL_HOST_ALLOWLISTS: Readonly<Record<EInvoicePullProviderId, readonly string[]>> = Object.freeze({
  viettel_sinvoice: Object.freeze(['api-vinvoice.viettel.vn', 'sinvoice.viettel.vn'] as const),
  vnpt_invoice: Object.freeze(['api.vnpt-invoice.com.vn', 'portal.vnpt-invoice.com.vn'] as const),
  bkav_ehoadon: Object.freeze(['ws.ehoadon.vn', 'api.ehoadon.vn'] as const),
  easyinvoice: Object.freeze(['api.easyinvoice.vn', 'app.easyinvoice.vn'] as const),
});

export const EINVOICE_LIFECYCLE_STATUSES = [
  'active',
  'adjusted_original',
  'adjusted',
  'replaced',
  'cancelled',
] as const;
export type EInvoiceLifecycleStatus = (typeof EINVOICE_LIFECYCLE_STATUSES)[number];

// Monotonic precedence order: higher rank always wins and never downgrades.
// Both `replaced` and `cancelled` are terminal void states that cannot revert to active or adjusted states.
const LIFECYCLE_RANK: Readonly<Record<EInvoiceLifecycleStatus, number>> = Object.freeze({
  active: 0,
  adjusted_original: 1,
  adjusted: 2,
  replaced: 3,
  cancelled: 4,
});

export function isTerminalLifecycleStatus(status: EInvoiceLifecycleStatus): boolean {
  return status === 'cancelled' || status === 'replaced';
}

export function mergeLifecycleStatus(
  current: EInvoiceLifecycleStatus,
  incoming: EInvoiceLifecycleStatus,
): EInvoiceLifecycleStatus {
  if (LIFECYCLE_RANK[incoming] > LIFECYCLE_RANK[current]) return incoming;
  return current;
}

function foldVietnameseLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function mapVietnameseLifecycleLabel(rawStatus: string | null | undefined): EInvoiceLifecycleStatus {
  if (rawStatus === null || rawStatus === undefined) return 'active';
  const raw = rawStatus.trim();
  if (raw === '') return 'active';

  const folded = foldVietnameseLower(raw);
  if (folded === 'cancelled' || folded === 'canceled' || folded === 'void' || folded === 'deleted') return 'cancelled';
  if (folded === 'replaced') return 'replaced';
  if (folded === 'adjusted_original' || folded === 'adjusted original') return 'adjusted_original';
  if (folded === 'adjusted') return 'adjusted';
  if (folded === 'active' || folded === 'valid' || folded === 'issued' || folded === 'original') return 'active';

  // Ignore negated phrases such as "chua huy" or "khong bi huy" so they never false-positive as cancelled.
  if (/\b(?:chua|khong)(?: bi)? (?:huy|xoa)\b/.test(folded)) return 'active';

  // Order matters: check voided/original phrases before standalone adjustment/replacement words.
  if (/\b(da bi huy|bi huy|huy bo|huy|xoa bo|xoa)\b/.test(folded)) return 'cancelled';
  if (/\bbi thay the\b/.test(folded)) return 'replaced';
  if (/\bbi dieu chinh\b/.test(folded)) return 'adjusted_original';
  if (/\bdieu chinh\b/.test(folded)) return 'adjusted';
  return 'active';
}

// Maps Vietnamese provider labels and common numeric codes into canonical monotonic lifecycle statuses.
// Distinguishes "da bi dieu chinh" (adjusted_original) from "dieu chinh" (adjusted), and "da bi thay the" (replaced)
// from a newly issued replacement invoice (active). Unknown strings default safely to `active` without forcing void.
export function mapProviderLifecycleStatus(
  provider: EInvoicePullProviderId,
  rawStatus: string | number | null | undefined,
): EInvoiceLifecycleStatus {
  if (rawStatus === null || rawStatus === undefined) return 'active';
  const raw = String(rawStatus).trim();
  if (raw === '') return 'active';

  // Common numeric status codes across VN e-invoice APIs (provider-specific codes handled before text fallback).
  if (provider === 'viettel_sinvoice') {
    if (raw === '0' || raw === '4' || raw === '6') return 'cancelled';
    if (raw === '2' || raw === 'replaced') return 'replaced';
    if (raw === '3' || raw === 'adjusted_original') return 'adjusted_original';
    if (raw === '5' || raw === 'adjusted') return 'adjusted';
    if (raw === '1') return 'active';
  } else if (provider === 'vnpt_invoice') {
    if (raw === '5' || raw === '6') return 'cancelled';
    if (raw === '3') return 'replaced';
    if (raw === '4') return 'adjusted_original';
    if (raw === '2') return 'adjusted';
    if (raw === '1') return 'active';
  } else if (provider === 'bkav_ehoadon') {
    if (raw === '3' || raw === '6') return 'cancelled';
    if (raw === '4' || raw === '7') return 'replaced';
    if (raw === '5' || raw === '8') return 'adjusted_original';
    if (raw === '9') return 'adjusted';
    if (raw === '1' || raw === '2') return 'active';
  } else if (provider === 'easyinvoice') {
    if (raw === '5' || raw === '6') return 'cancelled';
    if (raw === '3') return 'replaced';
    if (raw === '4') return 'adjusted_original';
    if (raw === '2') return 'adjusted';
    if (raw === '1') return 'active';
  }

  return mapVietnameseLifecycleLabel(raw);
}

export interface RetainedLifecycleRecord {
  readonly provider: EInvoicePullProviderId;
  readonly providerRef: string;
  readonly sellerTaxCode: string;
  readonly templateNo: string | null;
  readonly symbol: string;
  readonly number: string;
  readonly issueDate: string;
  readonly currency: string;
  readonly subtotal: string;
  readonly vatAmount: string;
  readonly total: string;
  readonly status: EInvoiceLifecycleStatus;
  readonly rawStatus: string | null;
  readonly rawXmlBytes: Uint8Array | null;
  readonly rawXmlSha256: string | null;
  readonly updatedAt: string;
}

export interface LifecycleUpdateResult {
  readonly record: RetainedLifecycleRecord;
  readonly statusChanged: boolean;
  readonly downgradedIgnored: boolean;
  readonly xmlPreserved: boolean;
  readonly xmlStored: boolean;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// Applies a monotonic lifecycle update without ever overwriting retained raw XML bytes.
export function applyLifecycleUpdate(
  existing: RetainedLifecycleRecord | null,
  incoming: Omit<RetainedLifecycleRecord, 'rawXmlSha256'>,
): LifecycleUpdateResult {
  if (!existing) {
    const hasIncomingXml = incoming.rawXmlBytes !== null && incoming.rawXmlBytes.byteLength > 0;
    const copiedXml = hasIncomingXml && incoming.rawXmlBytes ? new Uint8Array(incoming.rawXmlBytes) : null;
    return {
      record: {
        ...incoming,
        rawXmlBytes: copiedXml,
        rawXmlSha256: copiedXml ? sha256Hex(copiedXml) : null,
      },
      statusChanged: true,
      downgradedIgnored: false,
      xmlPreserved: false,
      xmlStored: copiedXml !== null,
    };
  }

  const nextStatus = mergeLifecycleStatus(existing.status, incoming.status);
  const statusChanged = nextStatus !== existing.status;
  const downgradedIgnored = LIFECYCLE_RANK[incoming.status] < LIFECYCLE_RANK[existing.status];

  const hadExistingXml = existing.rawXmlBytes !== null && existing.rawXmlBytes.byteLength > 0;
  const hasIncomingXml = incoming.rawXmlBytes !== null && incoming.rawXmlBytes.byteLength > 0;

  // Never overwrite already-retained raw XML bytes; only populate when previously absent.
  const finalXmlBytes = hadExistingXml
    ? existing.rawXmlBytes
    : hasIncomingXml && incoming.rawXmlBytes
      ? new Uint8Array(incoming.rawXmlBytes)
      : null;
  const finalXmlSha256 = hadExistingXml
    ? (existing.rawXmlSha256 ?? (existing.rawXmlBytes ? sha256Hex(existing.rawXmlBytes) : null))
    : finalXmlBytes
      ? sha256Hex(finalXmlBytes)
      : null;

  return {
    record: {
      ...existing,
      status: nextStatus,
      rawStatus: statusChanged ? incoming.rawStatus : existing.rawStatus,
      rawXmlBytes: finalXmlBytes,
      rawXmlSha256: finalXmlSha256,
      updatedAt: statusChanged || (!hadExistingXml && finalXmlBytes !== null) ? incoming.updatedAt : existing.updatedAt,
    },
    statusChanged,
    downgradedIgnored,
    xmlPreserved: hadExistingXml,
    xmlStored: !hadExistingXml && finalXmlBytes !== null,
  };
}

export const DEFAULT_PULL_TIMEOUT_MS = 10_000;
export const MAX_PULL_TIMEOUT_MS = 30_000;
export const DEFAULT_PULL_PAGE_SIZE = 50;
export const MAX_PULL_PAGE_SIZE = 100;
export const MAX_PULL_PAGES = 20;
export const DEFAULT_PULL_MAX_BYTES = 2 * 1024 * 1024;

export const PULL_SECURITY_ERROR_CODES = [
  'ssrf_blocked',
  'redirect_blocked',
  'fixture_forbidden_in_prod',
  'pagination_exceeded',
  'response_too_large',
  'invalid_credential_envelope',
  'xml_rejected',
  'invalid_amount',
  'timeout',
  'credentials',
  'unavailable',
] as const;
export type PullSecurityErrorCode = (typeof PULL_SECURITY_ERROR_CODES)[number];

export class EInvoicePullSecurityError extends Error {
  readonly code: PullSecurityErrorCode;
  constructor(code: PullSecurityErrorCode, message?: string) {
    // Messages are fixed/sanitized and never echo secrets, query strings, or upstream body text.
    super(message ?? `e-invoice pull error: ${code}`);
    this.name = 'EInvoicePullSecurityError';
    this.code = code;
  }
}

export function isProductionEnv(explicit?: boolean): boolean {
  // Never allow caller `explicit: false` to override a real production environment signal.
  if (explicit === true) return true;
  if (typeof process === 'undefined' || !process.env) return false;
  if (process.env.NODE_ENV === 'production') return true;
  const publicUrl = process.env.PUBLIC_URL?.trim().toLowerCase() ?? '';
  return publicUrl.startsWith('https://');
}

export function assertFixtureAllowed(mode: 'live' | 'fixture', isProduction?: boolean): void {
  if (mode === 'fixture' && isProductionEnv(isProduction)) {
    throw new EInvoicePullSecurityError(
      'fixture_forbidden_in_prod',
      'Fixture mode is forbidden in production',
    );
  }
}

// Validates strict HTTPS port 443 against the provider's exact host allowlist, refusing credentials, IP literals,
// non-443 ports, plain HTTP, trailing dots, and lookalike suffixes.
export function assertAllowedPullUrl(provider: EInvoicePullProviderId, rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Invalid provider URL');
  }
  if (url.protocol !== 'https:') {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Only HTTPS is allowed for e-invoice pull');
  }
  if (url.username !== '' || url.password !== '') {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Credentials in URL are forbidden');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Only port 443 is allowed for e-invoice pull');
  }
  const hostname = url.hostname.toLowerCase();
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (bareHost === '' || bareHost.endsWith('.') || isIP(bareHost) !== 0) {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Host literal or trailing dot is forbidden');
  }
  const allowed = EINVOICE_PULL_HOST_ALLOWLISTS[provider];
  if (!allowed.includes(bareHost)) {
    throw new EInvoicePullSecurityError('ssrf_blocked', 'Provider host is not in allowlist');
  }
  return url;
}

// ---------------------------------------------------------------------------
// Tenant-scoped AES-256-GCM credential envelope (32-byte key, 12-byte IV, AAD bound to org/entity/provider)
// ---------------------------------------------------------------------------

export interface PullCredentialScope {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly provider: EInvoicePullProviderId;
}

export interface EncryptedPullCredentialEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

function assertAesKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Encryption key must be 32 bytes');
  }
}

function scopeAad(scope: PullCredentialScope): Buffer {
  if (!scope.orgId.trim() || !scope.legalEntityId.trim() || !isEInvoicePullProvider(scope.provider)) {
    throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Invalid credential scope');
  }
  return Buffer.from(JSON.stringify([scope.orgId, scope.legalEntityId, scope.provider]), 'utf8');
}

export function sealPullCredential(
  plaintextSecret: string,
  key: Uint8Array,
  scope: PullCredentialScope,
): EncryptedPullCredentialEnvelope {
  assertAesKey(key);
  if (typeof plaintextSecret !== 'string' || plaintextSecret.trim() === '') {
    throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Credential plaintext is empty');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(scopeAad(scope));
  const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function openPullCredential(
  envelope: EncryptedPullCredentialEnvelope,
  key: Uint8Array,
  scope: PullCredentialScope,
): string {
  assertAesKey(key);
  if (
    !envelope ||
    envelope.version !== 1 ||
    envelope.alg !== 'aes-256-gcm' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ciphertext !== 'string'
  ) {
    throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Malformed credential envelope');
  }
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      throw new Error('bad length');
    }
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(scopeAad(scope));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new EInvoicePullSecurityError('invalid_credential_envelope', 'Failed to decrypt tenant credential');
  }
}

// ---------------------------------------------------------------------------
// Read-only transport & pull provider contract
// ---------------------------------------------------------------------------

export interface EInvoicePullRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly redirect: 'manual';
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

export interface EInvoicePullResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export type EInvoicePullTransport = (request: EInvoicePullRequest) => Promise<EInvoicePullResponse>;

export interface EInvoicePullListQuery {
  readonly fromDate: string;
  readonly toDate: string;
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly direction?: 'purchase' | 'sale';
  readonly timeoutMs?: number;
}

export interface EInvoicePullItem {
  readonly provider: EInvoicePullProviderId;
  readonly providerRef: string;
  readonly sellerTaxCode: string;
  readonly buyerTaxCode: string | null;
  readonly templateNo: string | null;
  readonly symbol: string;
  readonly number: string;
  readonly issueDate: string;
  readonly currency: string;
  readonly subtotal: string;
  readonly vatAmount: string;
  readonly total: string;
  readonly status: EInvoiceLifecycleStatus;
  readonly rawStatus: string | null;
}

export interface EInvoicePullListResult {
  readonly items: readonly EInvoicePullItem[];
  readonly pagesFetched: number;
  readonly truncated: boolean;
}

export interface EInvoicePullXmlQuery {
  readonly providerRef: string;
  readonly sellerTaxCode: string;
  readonly templateNo?: string | null;
  readonly symbol?: string | null;
  readonly number?: string | null;
  readonly timeoutMs?: number;
}

export interface EInvoicePullXmlResult {
  readonly providerRef: string;
  readonly xmlBytes: Uint8Array;
  readonly sha256: string;
}

export type EInvoicePullCredentialInput =
  | string
  | {
      readonly envelope: EncryptedPullCredentialEnvelope;
      readonly key: Uint8Array;
      readonly scope: PullCredentialScope;
    };

export interface EInvoicePullProvider {
  readonly id: EInvoicePullProviderId;
  readonly hosts: readonly string[];
  readonly readOnly: true;
  listInvoices(credential: EInvoicePullCredentialInput, query: EInvoicePullListQuery): Promise<EInvoicePullListResult>;
  fetchXml(credential: EInvoicePullCredentialInput, query: EInvoicePullXmlQuery): Promise<EInvoicePullXmlResult>;
}
