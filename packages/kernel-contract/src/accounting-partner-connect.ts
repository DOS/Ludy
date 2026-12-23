// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect contracts (ADR-0070, Refs #11267, #11698):
// OAuth 2.1 partner scopes, duration policies, grant and audit views,
// /partner/v1/* request/response DTOs, and strict SSRF-hardened
// ACCOUNTING_PARTNER_DIRECTORY_JSON parsing with zero vendor coupling.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zDocumentRequestItemStatus, zDocumentRequestStatus } from './finance-document-request.ts';
import { zAccountCode, zCountryCode, zId, zLocalDate, zLocalizationPack, zMoney } from './schemas.ts';

// ---------------------------------------------------------------------------
// OAuth 2.1 partner scopes and duration policy (ADR-0070 Sections 1-2)
// ---------------------------------------------------------------------------

export const PARTNER_SCOPE_IDS = [
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const;

export const PARTNER_OFFERED_SCOPES = [...PARTNER_SCOPE_IDS] as const;
export const PARTNER_BASELINE_SCOPE = 'finance:partner:read' as const;
export const PARTNER_WRITE_SCOPE_IDS = ['finance:partner:doc-request', 'finance:partner:propose'] as const;

export type PartnerScope = (typeof PARTNER_SCOPE_IDS)[number];
export type PartnerScopeId = PartnerScope;
export type PartnerWriteScope = (typeof PARTNER_WRITE_SCOPE_IDS)[number];

export const zPartnerScope = z.enum(PARTNER_SCOPE_IDS);

export const PARTNER_DURATIONS = ['30d', 'continuous'] as const;
export type PartnerDuration = (typeof PARTNER_DURATIONS)[number];
export const zPartnerDuration = z.enum(PARTNER_DURATIONS);

// ---------------------------------------------------------------------------
// Strict HTTPS URL and SSRF guard for partner directory and manifests
// ---------------------------------------------------------------------------

export const PARTNER_URL_MAX_LENGTH = 2048;

const IPV4_DOTTED_QUAD_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTNAME_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const OPAQUE_CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,256}$/;
const PRIVATE_DOMAIN_SUFFIX_RE = /(^|\.)(localhost|local|internal|lan|home\.arpa)$/;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const match = IPV4_DOTTED_QUAD_RE.exec(host);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isDisallowedIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 unspecified / current network
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast and 240.0.0.0/4 reserved/broadcast
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  if (!rawIp || rawIp.includes('%')) return null;
  let ip = rawIp.toLowerCase();

  // Expand trailing embedded IPv4 dotted quad if present (e.g. ::ffff:127.0.0.1).
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parsePart(doubleColonParts[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(doubleColonParts[0] ?? '');
  const right = parsePart(doubleColonParts[1] ?? '');
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isDisallowedIpv6(groups: readonly number[]): boolean {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (allZeroPrefix6 && g6 === 0 && g7 === 0) return true; // :: unspecified
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) return true; // ::1 loopback

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if ((g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) || allZeroPrefix6) {
    return isDisallowedIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }

  // IPv4-translated (::ffff:0:0:0/96)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isDisallowedIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }

  // NAT64 well-known prefix (64:ff9b::/96) and local-use NAT64 prefix (64:ff9b:1::/48, RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isDisallowedIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }

  // Teredo tunneling (2001::/32)
  if (g0 === 0x2001 && g1 === 0x0000) return true;

  // 6to4 (2002::/16) embedding an IPv4 address in g1..g2
  if (g0 === 0x2002) {
    return isDisallowedIpv4([(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff]);
  }

  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local address (ULA)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // 100::/64 discard-only

  return false;
}

function hasUnsafeAuthorityChars(raw: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return true;
  const afterScheme = raw.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  return authority.includes('@') || authority.includes('\\');
}

function hasControlOrWhitespace(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return /\s/.test(raw);
}

// Returns null when the URL is a safe public HTTPS URL, or a short reason code otherwise.
export function partnerHttpsUrlProblem(raw: string): string | null {
  if (raw.length === 0 || raw.length > PARTNER_URL_MAX_LENGTH) return 'length';
  if (hasControlOrWhitespace(raw)) return 'whitespace or control characters';
  if (!/^https:\/\//i.test(raw)) return 'only https';
  if (hasUnsafeAuthorityChars(raw)) return 'credentials or backslash in authority';

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a URL';
  }

  if (url.protocol !== 'https:') return 'only https';
  if (url.username !== '' || url.password !== '') return 'credentials in URL';

  const host = url.hostname.toLowerCase();
  if (!host) return 'missing host';

  if (host.startsWith('[') && host.endsWith(']')) {
    const groups = parseIpv6Groups(host.slice(1, -1));
    if (!groups) return 'invalid IPv6 host';
    if (isDisallowedIpv6(groups)) return 'disallowed IPv6 address';
    return null;
  }

  const normalized = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!normalized || normalized.includes('..')) return 'invalid host';

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    if (isDisallowedIpv4(ipv4)) return 'disallowed IPv4 address';
    return null;
  }

  if (normalized === 'localhost' || PRIVATE_DOMAIN_SUFFIX_RE.test(normalized)) {
    return 'private or loopback host';
  }

  if (!normalized.includes('.')) return 'single-label host';

  const labels = normalized.split('.');
  for (const label of labels) {
    if (!HOSTNAME_LABEL_RE.test(label)) return 'invalid host label';
  }
  const tld = labels[labels.length - 1] ?? '';
  if (/^\d+$/.test(tld)) return 'numeric TLD';

  return null;
}

export function isSafePartnerHttpsUrl(raw: string): boolean {
  return partnerHttpsUrlProblem(raw) === null;
}

export const zPartnerHttpsUrl = z
  .string()
  .trim()
  .min(1)
  .max(PARTNER_URL_MAX_LENGTH)
  .refine(isSafePartnerHttpsUrl, 'Must be a public https:// URL without credentials or private/loopback hosts');

// Server-generated download/manifest URLs (may point to localhost or LAN on self-hosted instances,
// but still forbid non-HTTP(S) schemes, credentials, backslashes, and control/whitespace characters).
export function isSafeServerUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > PARTNER_URL_MAX_LENGTH) return false;
  if (hasControlOrWhitespace(raw)) return false;
  if (!/^https?:\/\//i.test(raw)) return false;
  if (hasUnsafeAuthorityChars(raw)) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

export const zPartnerServerUrl = z
  .string()
  .trim()
  .min(1)
  .max(PARTNER_URL_MAX_LENGTH)
  .refine(isSafeServerUrl, 'Must be a valid http:// or https:// URL without credentials');

// OAuth client_id in the directory: either a safe HTTPS CIMD URL or an opaque DCR identifier.
export const zPartnerOAuthClientId = z
  .string()
  .trim()
  .min(1)
  .max(PARTNER_URL_MAX_LENGTH)
  .refine((value) => {
    if (value.includes(':') || value.includes('/')) {
      return isSafePartnerHttpsUrl(value);
    }
    return OPAQUE_CLIENT_ID_RE.test(value);
  }, 'Must be a public https:// CIMD URL or a valid opaque OAuth client_id');

// ---------------------------------------------------------------------------
// Configurable Partner Directory (ACCOUNTING_PARTNER_DIRECTORY_JSON)
// ---------------------------------------------------------------------------

export const ACCOUNTING_PARTNER_DIRECTORY_VERSION = 1 as const;
export const ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES = 32 * 1024;
export const ACCOUNTING_PARTNER_DIRECTORY_MAX_PARTNERS = 20;

export const zAccountingPartnerId = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}[a-z0-9]$/, 'Lowercase alphanumeric partner id (2-64 chars)');

export const zAccountingPartnerDirectoryEntry = z
  .strictObject({
    id: zAccountingPartnerId,
    name: z.string().trim().min(1).max(120),
    tagline: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(1000),
    logoUrl: zPartnerHttpsUrl,
    websiteUrl: zPartnerHttpsUrl,
    privacyUrl: zPartnerHttpsUrl,
    supportUrl: zPartnerHttpsUrl,
    oauthClientId: zPartnerOAuthClientId,
    authorizeInitiateUrl: zPartnerHttpsUrl,
    localizationPacks: z.array(zLocalizationPack).min(1).max(10),
    countryCodes: z.array(zCountryCode).min(1).max(50),
    recommendedScopes: z
      .array(zPartnerScope)
      .min(1)
      .max(PARTNER_SCOPE_IDS.length)
      .refine((scopes) => new Set(scopes).size === scopes.length, 'recommendedScopes must not contain duplicates')
      .refine((scopes) => scopes.includes(PARTNER_BASELINE_SCOPE), 'recommendedScopes must include finance:partner:read'),
    defaultDuration: zPartnerDuration,
    recommended: z.boolean().default(false),
  });
export type AccountingPartnerDirectoryEntry = z.infer<typeof zAccountingPartnerDirectoryEntry>;

export const zAccountingPartnerDirectory = z
  .strictObject({
    version: z.literal(ACCOUNTING_PARTNER_DIRECTORY_VERSION),
    partners: z.array(zAccountingPartnerDirectoryEntry).max(ACCOUNTING_PARTNER_DIRECTORY_MAX_PARTNERS),
  })
  .superRefine((directory, ctx) => {
    const seenIds = new Set<string>();
    const seenClientIds = new Set<string>();
    for (let i = 0; i < directory.partners.length; i++) {
      const entry = directory.partners[i];
      if (!entry) continue;
      if (seenIds.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate partner id: ${entry.id}`,
          path: ['partners', i, 'id'],
        });
      }
      seenIds.add(entry.id);
      if (seenClientIds.has(entry.oauthClientId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate oauthClientId: ${entry.oauthClientId}`,
          path: ['partners', i, 'oauthClientId'],
        });
      }
      seenClientIds.add(entry.oauthClientId);
    }
  });
export type AccountingPartnerDirectory = z.infer<typeof zAccountingPartnerDirectory>;

function emptyPartnerDirectory(): AccountingPartnerDirectory {
  return { version: ACCOUNTING_PARTNER_DIRECTORY_VERSION, partners: [] };
}

const utf8Encoder = new TextEncoder();

// Fail-safe parser for ACCOUNTING_PARTNER_DIRECTORY_JSON (ADR-0070 Section 4):
// - Unset or empty -> returns { version: 1, partners: [] } silently.
// - Exceeds 32 KB UTF-8, > 20 partners, malformed JSON, or schema violation ->
//   invokes onWarn (if provided) and returns { version: 1, partners: [] }.
export function parseAccountingPartnerDirectory(
  raw: string | undefined | null,
  onWarn?: (reason: string) => void,
): AccountingPartnerDirectory {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return emptyPartnerDirectory();
  }

  if (raw.length > ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES) {
    onWarn?.(
      `ACCOUNTING_PARTNER_DIRECTORY_JSON exceeds ${ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES} UTF-8 bytes (length ${raw.length}); falling back to empty directory`,
    );
    return emptyPartnerDirectory();
  }

  const byteLength = utf8Encoder.encode(raw).byteLength;
  if (byteLength > ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES) {
    onWarn?.(
      `ACCOUNTING_PARTNER_DIRECTORY_JSON exceeds ${ACCOUNTING_PARTNER_DIRECTORY_MAX_BYTES} UTF-8 bytes (${byteLength} bytes); falling back to empty directory`,
    );
    return emptyPartnerDirectory();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    onWarn?.('ACCOUNTING_PARTNER_DIRECTORY_JSON is not valid JSON; falling back to empty directory');
    return emptyPartnerDirectory();
  }

  const validated = zAccountingPartnerDirectory.safeParse(parsed);
  if (!validated.success) {
    const firstIssue = validated.error.issues[0];
    const issuePath = firstIssue && firstIssue.path.length > 0 ? firstIssue.path.join('.') : 'root';
    const issueMsg = firstIssue?.message ?? 'schema validation failed';
    onWarn?.(`ACCOUNTING_PARTNER_DIRECTORY_JSON invalid at ${issuePath}: ${issueMsg}; falling back to empty directory`);
    return emptyPartnerDirectory();
  }

  return validated.data;
}

// ---------------------------------------------------------------------------
// Grant and immutable access audit views (ADR-0070 Sections 2-3)
// ---------------------------------------------------------------------------

export const zPartnerGrantView = z.strictObject({
  id: zId,
  orgId: zId,
  oauthGrantId: z.string().min(1),
  clientId: z.string().min(1),
  clientName: z.string().min(1),
  clientHost: z.string(),
  directoryPartnerId: z.string().nullable(),
  verifiedDirectoryPartner: z.boolean(),
  consentedBy: zId,
  scopes: z.array(zPartnerScope).min(1),
  duration: zPartnerDuration,
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  revokedBy: zId.nullable(),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerGrantView = z.infer<typeof zPartnerGrantView>;

export const zPartnerGrantRevokeInput = z.strictObject({
  grantId: zId,
});
export type PartnerGrantRevokeInput = z.infer<typeof zPartnerGrantRevokeInput>;

export const zPartnerGrantRevokeResult = z.strictObject({
  grantId: zId,
  revoked: z.literal(true),
  revokedAt: z.iso.datetime({ offset: true }),
});
export type PartnerGrantRevokeResult = z.infer<typeof zPartnerGrantRevokeResult>;

// oRPC list/revoke/audit DTOs backed by Slice 1 kernel/finance queries (ADR-0070, Refs #11761).
export const zPartnerGrantListItem = z.strictObject({
  id: zId,
  consentedBy: zId,
  clientId: z.string().min(1),
  clientName: z.string().min(1),
  directoryPartnerId: z.string().nullable(),
  scopes: z.array(zPartnerScope).min(1),
  createdAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  revokedBy: zId.nullable(),
});
export type PartnerGrantListItem = z.infer<typeof zPartnerGrantListItem>;

export const zPartnerGrantRevokedOutput = z.strictObject({
  grantId: zId,
  revoked: z.literal(true),
});
export type PartnerGrantRevokedOutput = z.infer<typeof zPartnerGrantRevokedOutput>;

export const zPartnerAuditListInput = z.strictObject({
  grantId: zId.optional(),
  scopeUsed: zPartnerScope.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type PartnerAuditListInput = z.infer<typeof zPartnerAuditListInput>;

export const PARTNER_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type PartnerHttpMethod = (typeof PARTNER_HTTP_METHODS)[number];
export const zPartnerHttpMethod = z.enum(PARTNER_HTTP_METHODS);

export const zPartnerAuditListItem = z.strictObject({
  id: zId,
  grantId: zId,
  clientId: z.string().min(1),
  scopeUsed: zPartnerScope.nullable(),
  httpMethod: zPartnerHttpMethod,
  endpoint: z.string().min(1).max(256),
  httpStatus: z.number().int().min(100).max(599),
  requestRef: z.string().max(200).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type PartnerAuditListItem = z.infer<typeof zPartnerAuditListItem>;

export const zPartnerAccessAuditRow = z.strictObject({
  id: zId,
  orgId: zId,
  grantId: zId,
  clientId: z.string().min(1),
  scopeUsed: zPartnerScope.nullable(),
  httpMethod: zPartnerHttpMethod,
  endpoint: z.string().min(1).max(256),
  httpStatus: z.number().int().min(100).max(599),
  requestRef: z.string().max(200).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type PartnerAccessAuditRow = z.infer<typeof zPartnerAccessAuditRow>;

// ---------------------------------------------------------------------------
// Bidirectional /partner/v1/* DTOs (decimal strings for all money fields)
// ---------------------------------------------------------------------------

export const PARTNER_API_DEFAULT_LIMIT = 50;
export const PARTNER_API_MAX_LIMIT = 100;

export const zPartnerPageLimit = z.number().int().min(1).max(PARTNER_API_MAX_LIMIT).default(PARTNER_API_DEFAULT_LIMIT);
export const zPartnerCursor = z.string().trim().min(1).max(256);
export const zPartnerCurrencyCode = z.string().trim().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');
export const zPartnerPeriod = z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/, 'YYYY-MM or YYYY-Qn period');
export const zPartnerIdempotencyKey = z.string().trim().min(1).max(128);
export const zPartnerNonNegativeMoney = z.string().regex(/^\d{1,16}(\.\d{1,8})?$/, 'non-negative decimal string');

// GET /partner/v1/org
export const zPartnerOrgProfileResponse = z.strictObject({
  orgId: zId,
  name: z.string().min(1),
  taxCode: z.string().nullable(),
  countryCode: zCountryCode,
  localizationPack: zLocalizationPack,
  baseCurrency: zPartnerCurrencyCode,
  accountingStandard: zAccountingRegime,
});
export type PartnerOrgProfileResponse = z.infer<typeof zPartnerOrgProfileResponse>;

// GET /partner/v1/ledger/trial-balance
export const zPartnerTrialBalanceQuery = z
  .strictObject({
    fromDate: zLocalDate,
    toDate: zLocalDate,
    legalEntityId: zId.optional(),
  })
  .refine((q) => q.fromDate <= q.toDate, {
    message: 'fromDate must be on or before toDate',
    path: ['toDate'],
  });
export type PartnerTrialBalanceQuery = z.infer<typeof zPartnerTrialBalanceQuery>;

export const zPartnerTrialBalanceLine = z.strictObject({
  accountCode: zAccountCode,
  accountName: z.string().min(1),
  openingDebit: zMoney,
  openingCredit: zMoney,
  movementDebit: zMoney,
  movementCredit: zMoney,
  closingDebit: zMoney,
  closingCredit: zMoney,
});
export type PartnerTrialBalanceLine = z.infer<typeof zPartnerTrialBalanceLine>;

export const zPartnerTrialBalanceResponse = z.strictObject({
  orgId: zId,
  legalEntityId: zId.nullable(),
  fromDate: zLocalDate,
  toDate: zLocalDate,
  currency: zPartnerCurrencyCode,
  lines: z.array(zPartnerTrialBalanceLine),
  totals: z.strictObject({
    openingDebit: zMoney,
    openingCredit: zMoney,
    movementDebit: zMoney,
    movementCredit: zMoney,
    closingDebit: zMoney,
    closingCredit: zMoney,
  }),
});
export type PartnerTrialBalanceResponse = z.infer<typeof zPartnerTrialBalanceResponse>;

// GET /partner/v1/vouchers
export const PARTNER_VOUCHER_KINDS = ['journal_voucher', 'sales_invoice', 'purchase_bill', 'cash_voucher'] as const;
export type PartnerVoucherKind = (typeof PARTNER_VOUCHER_KINDS)[number];
export const zPartnerVoucherKind = z.enum(PARTNER_VOUCHER_KINDS);

export const zPartnerVouchersQuery = z
  .strictObject({
    fromDate: zLocalDate.optional(),
    toDate: zLocalDate.optional(),
    legalEntityId: zId.optional(),
    cursor: zPartnerCursor.optional(),
    limit: zPartnerPageLimit,
  })
  .refine((q) => !q.fromDate || !q.toDate || q.fromDate <= q.toDate, {
    message: 'fromDate must be on or before toDate',
    path: ['toDate'],
  });
export type PartnerVouchersQuery = z.infer<typeof zPartnerVouchersQuery>;

export const zPartnerVoucherSummary = z.strictObject({
  id: zId,
  kind: zPartnerVoucherKind,
  voucherNumber: z.string().min(1),
  voucherDate: zLocalDate,
  legalEntityId: zId.nullable(),
  partyName: z.string().nullable(),
  partyTaxCode: z.string().nullable(),
  currency: zPartnerCurrencyCode,
  subtotal: zMoney,
  vatTotal: zMoney,
  total: zMoney,
  status: z.enum(['posted', 'voided']),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerVoucherSummary = z.infer<typeof zPartnerVoucherSummary>;

export const zPartnerVouchersResponse = z.strictObject({
  items: z.array(zPartnerVoucherSummary),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerVouchersResponse = z.infer<typeof zPartnerVouchersResponse>;

// GET /partner/v1/bank-lines
export const PARTNER_BANK_RECONCILIATION_STATUSES = ['unmatched', 'matched', 'partially_matched', 'ignored'] as const;
export type PartnerBankReconciliationStatus = (typeof PARTNER_BANK_RECONCILIATION_STATUSES)[number];
export const zPartnerBankReconciliationStatus = z.enum(PARTNER_BANK_RECONCILIATION_STATUSES);

export const zPartnerBankLinesQuery = z
  .strictObject({
    fromDate: zLocalDate.optional(),
    toDate: zLocalDate.optional(),
    reconciliationStatus: zPartnerBankReconciliationStatus.optional(),
    cursor: zPartnerCursor.optional(),
    limit: zPartnerPageLimit,
  })
  .refine((q) => !q.fromDate || !q.toDate || q.fromDate <= q.toDate, {
    message: 'fromDate must be on or before toDate',
    path: ['toDate'],
  });
export type PartnerBankLinesQuery = z.infer<typeof zPartnerBankLinesQuery>;

export const zPartnerBankLineItem = z.strictObject({
  id: zId,
  legalEntityId: zId.nullable(),
  bankAccountRef: z.string().min(1),
  transactionDate: zLocalDate,
  amount: zMoney,
  currency: zPartnerCurrencyCode,
  description: z.string(),
  counterpartyName: z.string().nullable(),
  reconciliationStatus: zPartnerBankReconciliationStatus,
  matchedVoucherIds: z.array(zId),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerBankLineItem = z.infer<typeof zPartnerBankLineItem>;

export const zPartnerBankLinesResponse = z.strictObject({
  items: z.array(zPartnerBankLineItem),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerBankLinesResponse = z.infer<typeof zPartnerBankLinesResponse>;

// GET /partner/v1/tax/snapshots
export const PARTNER_TAX_TYPES = ['vat', 'cit'] as const;
export type PartnerTaxType = (typeof PARTNER_TAX_TYPES)[number];
export const zPartnerTaxType = z.enum(PARTNER_TAX_TYPES);

export const zPartnerTaxSnapshotsQuery = z.strictObject({
  period: zPartnerPeriod.optional(),
  taxType: zPartnerTaxType.optional(),
  cursor: zPartnerCursor.optional(),
  limit: zPartnerPageLimit,
});
export type PartnerTaxSnapshotsQuery = z.infer<typeof zPartnerTaxSnapshotsQuery>;

export const zPartnerTaxSnapshotItem = z.strictObject({
  id: zId,
  taxType: zPartnerTaxType,
  period: zPartnerPeriod,
  currency: zPartnerCurrencyCode,
  taxableBase: zMoney.nullable(),
  outputTax: zMoney,
  inputTax: zMoney,
  netPayable: zMoney,
  calculatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerTaxSnapshotItem = z.infer<typeof zPartnerTaxSnapshotItem>;

export const zPartnerTaxSnapshotsResponse = z.strictObject({
  items: z.array(zPartnerTaxSnapshotItem),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerTaxSnapshotsResponse = z.infer<typeof zPartnerTaxSnapshotsResponse>;

// GET /partner/v1/sync/delta
export const PARTNER_DELTA_ENTITY_TYPES = ['voucher', 'bank_line', 'document_request', 'proposal_decision'] as const;
export type PartnerDeltaEntityType = (typeof PARTNER_DELTA_ENTITY_TYPES)[number];
export const zPartnerDeltaEntityType = z.enum(PARTNER_DELTA_ENTITY_TYPES);

export const zPartnerSyncDeltaQuery = z.strictObject({
  cursor: zPartnerCursor.optional(),
  limit: zPartnerPageLimit,
});
export type PartnerSyncDeltaQuery = z.infer<typeof zPartnerSyncDeltaQuery>;

export const zPartnerSyncDeltaEvent = z.strictObject({
  cursor: zPartnerCursor,
  entityType: zPartnerDeltaEntityType,
  entityId: zId,
  changeType: z.enum(['created', 'updated', 'voided']),
  occurredAt: z.iso.datetime({ offset: true }),
});
export type PartnerSyncDeltaEvent = z.infer<typeof zPartnerSyncDeltaEvent>;

export const zPartnerSyncDeltaResponse = z.strictObject({
  events: z.array(zPartnerSyncDeltaEvent),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerSyncDeltaResponse = z.infer<typeof zPartnerSyncDeltaResponse>;

// GET /partner/v1/dossiers
export const zPartnerDossiersQuery = z.strictObject({
  fiscalYear: z.number().int().min(2000).max(2100).optional(),
  cursor: zPartnerCursor.optional(),
  limit: zPartnerPageLimit,
});
export type PartnerDossiersQuery = z.infer<typeof zPartnerDossiersQuery>;

export const zPartnerDossierSummary = z.strictObject({
  id: zId,
  legalEntityId: zId.nullable(),
  periodLabel: z.string().min(1),
  fromDate: zLocalDate,
  toDate: zLocalDate,
  readinessStatus: z.enum(['draft', 'ready', 'exported']),
  documentCount: z.number().int().nonnegative(),
  manifestUrl: zPartnerServerUrl.nullable(),
  manifestExpiresAt: z.iso.datetime({ offset: true }).nullable(),
  generatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerDossierSummary = z.infer<typeof zPartnerDossierSummary>;

export const zPartnerDossiersResponse = z.strictObject({
  items: z.array(zPartnerDossierSummary),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerDossiersResponse = z.infer<typeof zPartnerDossiersResponse>;

// POST / GET /partner/v1/document-requests
export const zPartnerDocumentRequestCreateInput = z.strictObject({
  idempotencyKey: zPartnerIdempotencyKey,
  legalEntityId: zId,
  bankLineIds: z
    .array(zId)
    .min(1)
    .max(50)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, 'bankLineIds must be distinct'),
  recipientName: z.string().trim().min(1).max(200),
  recipientEmail: z.string().trim().email().max(320).optional(),
  dueDate: zLocalDate.optional(),
  note: z.string().trim().max(2000).optional(),
});
export type PartnerDocumentRequestCreateInput = z.infer<typeof zPartnerDocumentRequestCreateInput>;

export const zPartnerDocumentRequestEvidenceLink = z.strictObject({
  fileId: zId,
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  downloadUrl: zPartnerServerUrl,
  expiresAt: z.iso.datetime({ offset: true }),
});
export type PartnerDocumentRequestEvidenceLink = z.infer<typeof zPartnerDocumentRequestEvidenceLink>;

export const zPartnerDocumentRequestSummary = z.strictObject({
  id: zId,
  legalEntityId: zId,
  status: zDocumentRequestStatus,
  recipientName: z.string(),
  dueDate: zLocalDate,
  note: z.string().nullable(),
  openItemCount: z.number().int().nonnegative(),
  receivedCount: z.number().int().nonnegative(),
  evidenceLinks: z.array(zPartnerDocumentRequestEvidenceLink).default([]),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerDocumentRequestSummary = z.infer<typeof zPartnerDocumentRequestSummary>;

export const zPartnerDocumentRequestCreateResponse = z.strictObject({
  request: zPartnerDocumentRequestSummary,
});
export type PartnerDocumentRequestCreateResponse = z.infer<typeof zPartnerDocumentRequestCreateResponse>;

export const zPartnerDocumentRequestsListQuery = z.strictObject({
  status: zDocumentRequestStatus.optional(),
  cursor: zPartnerCursor.optional(),
  limit: zPartnerPageLimit,
});
export type PartnerDocumentRequestsListQuery = z.infer<typeof zPartnerDocumentRequestsListQuery>;

export const zPartnerDocumentRequestsListResponse = z.strictObject({
  items: z.array(zPartnerDocumentRequestSummary),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerDocumentRequestsListResponse = z.infer<typeof zPartnerDocumentRequestsListResponse>;

// POST /partner/v1/proposals/journal, POST /partner/v1/proposals/reconciliation, GET /partner/v1/proposals
export const PARTNER_PROPOSAL_KINDS = ['journal', 'reconciliation'] as const;
export type PartnerProposalKind = (typeof PARTNER_PROPOSAL_KINDS)[number];
export const zPartnerProposalKind = z.enum(PARTNER_PROPOSAL_KINDS);

export const PARTNER_PROPOSAL_STATUSES = ['pending_approval', 'approved', 'rejected', 'applied'] as const;
export type PartnerProposalStatus = (typeof PARTNER_PROPOSAL_STATUSES)[number];
export const zPartnerProposalStatus = z.enum(PARTNER_PROPOSAL_STATUSES);

const NON_ZERO_DECIMAL_RE = /[1-9]/;

export const zPartnerJournalProposalLine = z
  .strictObject({
    lineNo: z.number().int().positive(),
    accountCode: zAccountCode,
    debit: zPartnerNonNegativeMoney,
    credit: zPartnerNonNegativeMoney,
    memo: z.string().trim().max(1000).default(''),
  })
  .refine(
    (line) => NON_ZERO_DECIMAL_RE.test(line.debit) !== NON_ZERO_DECIMAL_RE.test(line.credit),
    'Each journal line must have either a positive debit or a positive credit, not both or neither',
  );
export type PartnerJournalProposalLine = z.infer<typeof zPartnerJournalProposalLine>;

export const zPartnerJournalProposalCreateInput = z.strictObject({
  idempotencyKey: zPartnerIdempotencyKey,
  legalEntityId: zId.optional(),
  entryDate: zLocalDate,
  currency: zPartnerCurrencyCode,
  description: z.string().trim().min(1).max(500),
  referenceCode: z.string().trim().max(100).optional(),
  lines: z
    .array(zPartnerJournalProposalLine)
    .min(2)
    .max(200)
    .refine((lines) => new Set(lines.map((line) => line.lineNo)).size === lines.length, 'lineNo values must be distinct'),
});
export type PartnerJournalProposalCreateInput = z.infer<typeof zPartnerJournalProposalCreateInput>;

export const zPartnerReconciliationProposalCreateInput = z.strictObject({
  idempotencyKey: zPartnerIdempotencyKey,
  legalEntityId: zId.optional(),
  bankLineId: zId,
  voucherId: zId,
  matchedAmount: zPartnerNonNegativeMoney.refine((v) => NON_ZERO_DECIMAL_RE.test(v), 'matchedAmount must be positive'),
  currency: zPartnerCurrencyCode,
  note: z.string().trim().max(1000).optional(),
});
export type PartnerReconciliationProposalCreateInput = z.infer<typeof zPartnerReconciliationProposalCreateInput>;

export const zPartnerProposalSummary = z.strictObject({
  id: zId,
  kind: zPartnerProposalKind,
  status: zPartnerProposalStatus,
  legalEntityId: zId.nullable(),
  summary: z.string(),
  currency: zPartnerCurrencyCode,
  totalAmount: zMoney,
  reviewerNote: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type PartnerProposalSummary = z.infer<typeof zPartnerProposalSummary>;

export const zPartnerProposalCreateResponse = z.strictObject({
  proposal: zPartnerProposalSummary,
});
export type PartnerProposalCreateResponse = z.infer<typeof zPartnerProposalCreateResponse>;

export const zPartnerProposalsListQuery = z.strictObject({
  kind: zPartnerProposalKind.optional(),
  status: zPartnerProposalStatus.optional(),
  cursor: zPartnerCursor.optional(),
  limit: zPartnerPageLimit,
});
export type PartnerProposalsListQuery = z.infer<typeof zPartnerProposalsListQuery>;

export const zPartnerProposalsListResponse = z.strictObject({
  items: z.array(zPartnerProposalSummary),
  nextCursor: zPartnerCursor.nullable(),
  hasMore: z.boolean(),
});
export type PartnerProposalsListResponse = z.infer<typeof zPartnerProposalsListResponse>;

// ---------------------------------------------------------------------------
// Org-facing Partner Requests & Proposals Inbox (#11953, Refs #11267, ADR-0070)
// ---------------------------------------------------------------------------

export const zPartnerInboxInput = z.strictObject({
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type PartnerInboxInput = z.infer<typeof zPartnerInboxInput>;

export const zPartnerInboxDocumentRequestItem = z.strictObject({
  id: zId,
  bankLineId: zId,
  status: zDocumentRequestItemStatus,
  receivedFileCount: z.number().int().nonnegative(),
  bankAccount: z.string(),
  valueDate: zLocalDate,
  amount: zMoney,
  currency: zPartnerCurrencyCode,
  description: z.string(),
});
export type PartnerInboxDocumentRequestItem = z.infer<typeof zPartnerInboxDocumentRequestItem>;

export const zPartnerInboxDocumentRequest = z.strictObject({
  id: zId,
  legalEntityId: zId,
  status: zDocumentRequestStatus,
  partnerGrantId: zId.nullable(),
  partnerName: z.string().nullable(),
  recipientName: z.string(),
  dueDate: zLocalDate,
  overdue: z.boolean(),
  note: z.string().nullable(),
  openItemCount: z.number().int().nonnegative(),
  receivedItemCount: z.number().int().nonnegative(),
  totalItemCount: z.number().int().nonnegative(),
  generalFileCount: z.number().int().nonnegative(),
  items: z.array(zPartnerInboxDocumentRequestItem),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type PartnerInboxDocumentRequest = z.infer<typeof zPartnerInboxDocumentRequest>;

export const zPartnerInboxProposal = z.strictObject({
  id: zId,
  kind: zPartnerProposalKind,
  status: zPartnerProposalStatus,
  legalEntityId: zId.nullable(),
  partnerGrantId: zId.nullable(),
  partnerName: z.string().nullable(),
  summary: z.string(),
  currency: zPartnerCurrencyCode,
  totalAmount: zMoney,
  reviewerNote: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type PartnerInboxProposal = z.infer<typeof zPartnerInboxProposal>;

export const zPartnerInboxResponse = z.strictObject({
  hasPartnerGrants: z.boolean(),
  activeGrantCount: z.number().int().nonnegative(),
  documentRequests: z.array(zPartnerInboxDocumentRequest),
  proposals: z.array(zPartnerInboxProposal),
});
export type PartnerInboxResponse = z.infer<typeof zPartnerInboxResponse>;

export const zPartnerDocumentRequestFulfillInput = z.strictObject({
  requestId: zId,
  itemId: zId.optional(),
  fileId: zId,
});
export type PartnerDocumentRequestFulfillInput = z.infer<typeof zPartnerDocumentRequestFulfillInput>;

export const zPartnerDocumentRequestFulfillResult = z.strictObject({
  requestId: zId,
  itemId: zId.nullable(),
  fileId: zId,
  requestStatus: zDocumentRequestStatus,
  itemStatus: zDocumentRequestItemStatus.nullable(),
  alreadyAttached: z.boolean(),
});
export type PartnerDocumentRequestFulfillResult = z.infer<typeof zPartnerDocumentRequestFulfillResult>;
