// SPDX-License-Identifier: AGPL-3.0-only
// Kernel service for BYO external enrichment connectors (#9548):
// - Seals per-org BYO API keys using CredentialBroker (AES-GCM envelope, context-bound to
//   (orgId, 'crm.enrichment_connector', connectorId)). Plaintext keys are NEVER logged, audited, or returned.
// - Executes outbound HTTP calls strictly outside DB transactions using @ludy/kernel-runtime guardedRequest
//   (HTTPS-only, public IP SSRF blocking, zero redirects, <= 8 s timeout, <= 512 KiB cap, per-org & per-user
//   rate limits, strict Zod JSON response validation).
// - lookupWithConnector stages validated results only as tainted proposals via crm.enrichment.external_proposal.stage;
//   parties are never mutated without explicit human review.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ENRICHMENT_CONNECTOR_AUTH_HEADER_RE,
  ENRICHMENT_CONNECTOR_BINDING_PROVIDER,
  ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES,
  ENRICHMENT_CONNECTOR_URL_MAX,
  ENRICHMENT_EXTERNAL_PROPOSAL_STAGE_MAX,
  ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX,
  PARTY_JOB_TITLE_MAX_LENGTH,
  normalizePartyJobTitle,
  normalizePartyWebsite,
  normalizeTaxCode,
  type CrmEnrichmentConnectorLookupInput,
  type CrmEnrichmentConnectorLookupOutput,
  type CrmEnrichmentConnectorTestOutput,
  type CrmEnrichmentConnectorUpsertCommand,
  type CrmEnrichmentConnectorUpsertInput,
  type CrmEnrichmentExternalProposalStageOutput,
  type EnrichmentConnectorPreset,
  type EnrichmentConnectorSummary,
  type EnrichmentConnectorTestStatus,
  type EnrichmentExternalCandidatePreview,
  type EnrichmentExternalProposalField,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  guardedRequest,
  type CredentialBroker,
  type EgressOptions,
  type GuardedRequest,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import type { ConnectorExecutionContextOutput } from '@ludy/mod-crm';
import { normalizePublicHttpsUrl } from './crm-enrichment-website.ts';
import { RateLimiter } from './rate-limit.ts';

export const CONNECTOR_TIMEOUT_MS = 8_000;
export const CONNECTOR_MAX_BYTES = 512 * 1024;
export const CONNECTOR_BINDING_PROVIDER = ENRICHMENT_CONNECTOR_BINDING_PROVIDER;
const SENSITIVE_QUERY_TOKEN_RE =
  /^(?:key|keys|apikey|accesskey|secretkey|privatekey|publickey|subscriptionkey|appkey|appcode|clientkey|consumerkey|masterkey|token|tokens|apitoken|authtoken|accesstoken|refreshtoken|idtoken|bearertoken|sessiontoken|secret|secrets|clientsecret|appsecret|pass|password|passwd|pwd|passphrase|auth|authn|authz|authorization|cred|creds|credential|credentials|bearer|oauth|jwt|pat|session|sessid|sid|cookie|cookies|subscription|sig|signature|hmac)$/i;
const SENSITIVE_QUERY_GLUED_RE =
  /(?:apikey|accesskey|secretkey|privatekey|subscriptionkey|appkey|appcode|clientkey|authtoken|accesstoken|refreshtoken|bearertoken|apitoken|sessiontoken|clientsecret|appsecret|password|passwd|credential|authorization|signature)/i;
const SENSITIVE_QUERY_VALUE_RE = /^(?:bearer|basic)\s+/i;
const TAX_TEMPLATE_RE = /(?:\{|%7b)(?:taxCode|mst)(?:\}|%7d)/i;
const TAX_TEMPLATE_GLOBAL_RE = /(?:\{|%7b)(?:taxCode|mst)(?:\}|%7d)/gi;
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;
const PARTY_NAME_MAX_LENGTH = 300;
const DESCRIPTION_MAX_LENGTH = 300;
const EMAIL_MAX_LENGTH = 254;
const ADDRESS_MAX_LENGTH = 500;
const ERASED_TEXT_MARK = '[đã xóa]';
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';

export interface EnrichmentConnectorServiceOptions {
  request?: typeof guardedRequest;
  resolve?: EgressOptions['resolve'];
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
  perUserPerMinute?: number;
  perOrgPerMinute?: number;
}

export interface ConnectorCallContext {
  runtime: Pick<Runtime, 'query' | 'execute'>;
  broker: CredentialBroker;
  orgId: string;
  actor: UserActor;
}

/** Masks an API key to a fixed non-reversible suffix preview without revealing short secrets in full. */
export function maskApiKeySuffix(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length > 8) return `••••${trimmed.slice(-4)}`;
  if (trimmed.length > 4) return `••••${trimmed.slice(-2)}`;
  return '••••';
}

function assertBrokerConfigured(broker: CredentialBroker | undefined): CredentialBroker {
  if (!broker || broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  return broker;
}

function isSensitiveQueryParamName(rawName: string): boolean {
  const trimmed = rawName.trim();
  if (!trimmed) return false;
  const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const segments = snake.split(/[^a-z0-9]+/).filter(Boolean);
  if (segments.some((seg) => SENSITIVE_QUERY_TOKEN_RE.test(seg))) {
    return true;
  }
  return SENSITIVE_QUERY_GLUED_RE.test(segments.join(''));
}

function hasCredentialQueryParam(parsed: URL): boolean {
  for (const [k, v] of parsed.searchParams.entries()) {
    if (isSensitiveQueryParamName(k) || SENSITIVE_QUERY_VALUE_RE.test(v.trim())) {
      return true;
    }
  }
  return false;
}

function hasTemplatePlaceholderInAuthority(rawUrl: string, parsed: URL): boolean {
  let decodedHost = parsed.hostname;
  try {
    decodedHost = decodeURIComponent(parsed.hostname);
  } catch {
    return true;
  }
  const authorityMatch = /^https:\/\/([^/?#]+)/i.exec(rawUrl.trim());
  const rawAuthority = authorityMatch?.[1] ?? '';
  return (
    TAX_TEMPLATE_RE.test(parsed.hostname) ||
    TAX_TEMPLATE_RE.test(decodedHost) ||
    TAX_TEMPLATE_RE.test(rawAuthority) ||
    parsed.hostname.includes('%') ||
    decodedHost.includes('{') ||
    decodedHost.includes('}')
  );
}

/** Ensures a connector URL is valid public HTTPS without embedded credentials, authority templates, query secrets, private IPs, or custom ports. */
export function assertPublicConnectorUrl(rawUrl: string): string {
  const parsed = normalizePublicHttpsUrl(rawUrl);
  if (!parsed || parsed.toString().length > ENRICHMENT_CONNECTOR_URL_MAX || hasTemplatePlaceholderInAuthority(rawUrl, parsed)) {
    throw new DomainError(
      'ENRICHMENT_CONNECTOR_URL_INVALID',
      422,
      'Địa chỉ endpoint phải dùng HTTPS công khai hợp lệ và không trỏ vào mạng nội bộ',
    );
  }
  if (hasCredentialQueryParam(parsed)) {
    throw new DomainError(
      'ENRICHMENT_CONNECTOR_URL_INVALID',
      422,
      'Không gắn API key hoặc token vào tham số URL; hãy nhập vào ô API key để hệ thống mã hóa',
    );
  }
  return parsed.toString();
}

function cleanOneLine(raw: string, maxLen: number): string | null {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim() || null;
}

function sanitizeCandidateValue(
  partyKind: 'person' | 'organization',
  field: EnrichmentExternalProposalField,
  raw: string,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmedSentinel = raw.trim();
  if (trimmedSentinel === ERASED_TEXT_MARK || trimmedSentinel === ERASED_PARTY_NAME) {
    return null;
  }
  if (field === 'company') {
    // External directory names cannot guess internal org UUIDs; map organization names to 'name' on companies.
    return null;
  }
  if (field === 'name') {
    const cleaned = cleanOneLine(raw, PARTY_NAME_MAX_LENGTH);
    if (!cleaned || /\p{Cc}/u.test(raw) || cleaned === ERASED_TEXT_MARK || cleaned === ERASED_PARTY_NAME) {
      return null;
    }
    return cleaned;
  }
  if (field === 'email') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed.length > EMAIL_MAX_LENGTH || trimmed.includes('..') || /\p{Cc}/u.test(raw)) return null;
    return z.email().safeParse(trimmed).success ? trimmed : null;
  }
  if (field === 'phone') {
    if (/\p{Cc}/u.test(raw)) return null;
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned.length > 30 || !PHONE_PATTERN.test(cleaned) || !/(?:.*\d){3}/.test(cleaned)) return null;
    return cleaned;
  }
  if (field === 'job_title') {
    const jobTitle = normalizePartyJobTitle(raw);
    return jobTitle && jobTitle.length <= PARTY_JOB_TITLE_MAX_LENGTH ? jobTitle : null;
  }
  if (field === 'tax_code') {
    return normalizeTaxCode(raw);
  }
  if (field === 'address') {
    if (/\p{Cc}/u.test(raw.replace(/[\r\n\t]/g, ' '))) return null;
    const cleaned = raw.replace(/\s+/g, ' ').trim();
    return cleaned && cleaned.length <= ADDRESS_MAX_LENGTH ? cleaned : null;
  }
  if (field === 'website') {
    return normalizePartyWebsite(raw) ?? null;
  }
  if (field === 'logo_url') {
    const url = normalizePartyWebsite(raw);
    return url && url.startsWith('https://') ? url : null;
  }
  if (/\p{Cc}/u.test(raw.replace(/[\r\n\t]/g, ' '))) return null;
  const desc = cleanOneLine(raw, DESCRIPTION_MAX_LENGTH);
  if (!desc || desc.length > ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX) return null;
  if (desc === ERASED_TEXT_MARK || desc === ERASED_PARTY_NAME) return null;
  return desc;
}

const zNameObject = z.looseObject({
  fullName: z.string().nullish(),
  full_name: z.string().nullish(),
  givenName: z.string().nullish(),
  given_name: z.string().nullish(),
  firstName: z.string().nullish(),
  first_name: z.string().nullish(),
  familyName: z.string().nullish(),
  family_name: z.string().nullish(),
  lastName: z.string().nullish(),
  last_name: z.string().nullish(),
});

const zPhoneObject = z.looseObject({
  sanitized_number: z.string().nullish(),
  raw_number: z.string().nullish(),
  number: z.string().nullish(),
  value: z.string().nullish(),
});

const zPhoneEntry = z.union([z.string(), zPhoneObject]);

const zEmploymentObject = z.looseObject({
  domain: z.string().nullish(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  position: z.string().nullish(),
});

const zSiteObject = z.union([
  z.string(),
  z.looseObject({
    url: z.string().nullish(),
    website: z.string().nullish(),
    domain: z.string().nullish(),
    phoneNumbers: z.array(zPhoneEntry).max(10).nullish(),
  }),
]);

const zFlatCandidateObject = z.looseObject({
  name: z.union([z.string(), zNameObject]).nullish(),
  full_name: z.string().nullish(),
  fullName: z.string().nullish(),
  first_name: z.string().nullish(),
  firstName: z.string().nullish(),
  last_name: z.string().nullish(),
  lastName: z.string().nullish(),
  company_name: z.string().nullish(),
  companyName: z.string().nullish(),
  ten_cong_ty: z.string().nullish(),
  email: z.string().nullish(),
  phone: z.string().nullish(),
  phone_number: z.string().nullish(),
  phoneNumber: z.string().nullish(),
  sanitized_phone: z.string().nullish(),
  primary_phone: zPhoneEntry.nullish(),
  phone_numbers: z.array(zPhoneEntry).max(10).nullish(),
  phoneNumbers: z.array(zPhoneEntry).max(10).nullish(),
  dien_thoai: z.string().nullish(),
  position: z.string().nullish(),
  title: z.string().nullish(),
  job_title: z.string().nullish(),
  jobTitle: z.string().nullish(),
  employment: zEmploymentObject.nullish(),
  tax_code: z.string().nullish(),
  taxCode: z.string().nullish(),
  ma_so_thue: z.string().nullish(),
  mst: z.string().nullish(),
  address: z.string().nullish(),
  raw_address: z.string().nullish(),
  street_address: z.string().nullish(),
  dia_chi: z.string().nullish(),
  location: z.string().nullish(),
  website: z.string().nullish(),
  website_url: z.string().nullish(),
  primary_domain: z.string().nullish(),
  domain: z.string().nullish(),
  site: zSiteObject.nullish(),
  description: z.string().nullish(),
  short_description: z.string().nullish(),
  seo_description: z.string().nullish(),
  logo: z.string().nullish(),
  logo_url: z.string().nullish(),
  logoUrl: z.string().nullish(),
});

const zCandidateEntry = z.strictObject({
  field: z.enum([
    'name',
    'email',
    'phone',
    'company',
    'job_title',
    'tax_code',
    'address',
    'website',
    'description',
    'logo_url',
  ]),
  value: z.string().max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX),
});

const zResponseEnvelope = z.looseObject({
  candidates: z.array(zCandidateEntry).max(30).nullish(),
  data: zFlatCandidateObject.nullish(),
  candidate: zFlatCandidateObject.nullish(),
  person: zFlatCandidateObject
    .extend({
      organization: zFlatCandidateObject.nullish(),
    })
    .nullish(),
  organization: zFlatCandidateObject.nullish(),
});

const RECOGNIZED_FLAT_KEYS = [
  'name',
  'full_name',
  'fullName',
  'first_name',
  'firstName',
  'last_name',
  'lastName',
  'company_name',
  'companyName',
  'ten_cong_ty',
  'email',
  'phone',
  'phone_number',
  'phoneNumber',
  'sanitized_phone',
  'primary_phone',
  'phone_numbers',
  'phoneNumbers',
  'dien_thoai',
  'position',
  'title',
  'job_title',
  'jobTitle',
  'employment',
  'tax_code',
  'taxCode',
  'ma_so_thue',
  'mst',
  'address',
  'raw_address',
  'street_address',
  'dia_chi',
  'location',
  'website',
  'website_url',
  'primary_domain',
  'domain',
  'site',
  'description',
  'short_description',
  'seo_description',
  'logo',
  'logo_url',
  'logoUrl',
] as const;

const RECOGNIZED_ENVELOPE_KEYS = ['candidates', 'data', 'candidate', 'person', 'organization'] as const;

function hasErrorEnvelopeIndicator(record: Record<string, unknown>): boolean {
  if (record.error !== undefined && record.error !== null && record.error !== false && record.error !== '') {
    return true;
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return true;
  }
  if (record.ok === false || record.success === false) {
    return true;
  }
  if (typeof record.status === 'string' && /^(?:error|failed|failure|invalid|denied)$/i.test(record.status.trim())) {
    return true;
  }
  return false;
}

function pickFirstString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') return val;
  }
  return null;
}

function addCandidateIfValid(
  out: EnrichmentExternalCandidatePreview[],
  seen: Set<string>,
  partyKind: 'person' | 'organization',
  field: EnrichmentExternalProposalField,
  rawValue: string | null | undefined,
): void {
  if (!rawValue || out.length >= ENRICHMENT_EXTERNAL_PROPOSAL_STAGE_MAX) return;
  const clean = sanitizeCandidateValue(partyKind, field, rawValue);
  if (!clean) return;
  const key = `${field}:${clean.toLowerCase()}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ field, value: clean });
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function extractPhoneEntryValue(entry: unknown): string | null {
  if (typeof entry === 'string' && entry.trim() !== '') return entry;
  return pickFirstString(asRecord(entry), ['sanitized_number', 'number', 'raw_number', 'value']);
}

function extractPhoneCandidate(obj: Record<string, unknown>, partyKind: 'person' | 'organization'): string | null {
  const flatPhone = pickFirstString(obj, ['phone', 'phone_number', 'phoneNumber', 'sanitized_phone', 'dien_thoai']);
  if (flatPhone) return flatPhone;
  const primaryPhone = extractPhoneEntryValue(obj.primary_phone);
  if (primaryPhone) return primaryPhone;
  for (const list of [obj.phone_numbers, obj.phoneNumbers]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const val = extractPhoneEntryValue(item);
      if (val) return val;
    }
  }
  if (partyKind === 'organization') {
    const siteObj = asRecord(obj.site);
    if (siteObj && Array.isArray(siteObj.phoneNumbers)) {
      for (const item of siteObj.phoneNumbers) {
        const val = extractPhoneEntryValue(item);
        if (val) return val;
      }
    }
  }
  return null;
}

function extractStructuredName(obj: Record<string, unknown>, partyKind: 'person' | 'organization'): string | null {
  if (partyKind === 'organization') {
    const orgStringName = pickFirstString(obj, [
      'name',
      'company_name',
      'companyName',
      'ten_cong_ty',
      'full_name',
      'fullName',
    ]);
    if (orgStringName) return orgStringName;
    const nameObj = asRecord(obj.name);
    return pickFirstString(nameObj, ['fullName', 'full_name']);
  }

  const directPersonName = pickFirstString(obj, ['full_name', 'fullName', 'name']);
  if (directPersonName) return directPersonName;

  const nameObj = asRecord(obj.name);
  if (nameObj) {
    const objFull = pickFirstString(nameObj, ['fullName', 'full_name']);
    if (objFull) return objFull;
    const given = pickFirstString(nameObj, ['givenName', 'given_name', 'firstName', 'first_name']);
    const family = pickFirstString(nameObj, ['familyName', 'family_name', 'lastName', 'last_name']);
    const combined = [given, family].filter(Boolean).join(' ').trim();
    if (combined) return combined;
  }

  const first = pickFirstString(obj, ['first_name', 'firstName']);
  const last = pickFirstString(obj, ['last_name', 'lastName']);
  const full = [first, last].filter(Boolean).join(' ').trim();
  return full || null;
}

function extractFlatObjectCandidates(
  out: EnrichmentExternalCandidatePreview[],
  seen: Set<string>,
  partyKind: 'person' | 'organization',
  obj: Record<string, unknown> | undefined,
): void {
  if (!obj) return;
  addCandidateIfValid(out, seen, partyKind, 'name', extractStructuredName(obj, partyKind));
  addCandidateIfValid(out, seen, partyKind, 'email', pickFirstString(obj, ['email']));
  addCandidateIfValid(out, seen, partyKind, 'phone', extractPhoneCandidate(obj, partyKind));
  const employmentObj = asRecord(obj.employment);
  const jobTitle =
    pickFirstString(obj, ['job_title', 'jobTitle', 'position', 'title']) ??
    (partyKind === 'person' ? pickFirstString(employmentObj, ['title', 'position']) : null);
  addCandidateIfValid(out, seen, partyKind, 'job_title', jobTitle);
  addCandidateIfValid(
    out,
    seen,
    partyKind,
    'tax_code',
    pickFirstString(obj, ['tax_code', 'taxCode', 'ma_so_thue', 'mst']),
  );
  addCandidateIfValid(
    out,
    seen,
    partyKind,
    'address',
    pickFirstString(obj, ['address', 'raw_address', 'street_address', 'dia_chi', 'location']),
  );
  const siteObj = partyKind === 'organization' ? asRecord(obj.site) : undefined;
  const rawWebsite =
    pickFirstString(obj, ['website', 'website_url']) ??
    (partyKind === 'organization'
      ? typeof obj.site === 'string'
        ? obj.site
        : pickFirstString(siteObj, ['url', 'website'])
      : null);
  if (rawWebsite) {
    addCandidateIfValid(out, seen, partyKind, 'website', rawWebsite);
  } else {
    const rawDomain =
      pickFirstString(obj, ['primary_domain', 'domain']) ??
      pickFirstString(siteObj, ['domain']) ??
      (partyKind === 'organization' ? pickFirstString(employmentObj, ['domain']) : null);
    if (rawDomain && !rawDomain.includes('://') && rawDomain.includes('.')) {
      addCandidateIfValid(out, seen, partyKind, 'website', `https://${rawDomain.trim()}`);
    }
  }
  addCandidateIfValid(
    out,
    seen,
    partyKind,
    'description',
    pickFirstString(obj, ['description', 'short_description', 'seo_description']),
  );
  addCandidateIfValid(
    out,
    seen,
    partyKind,
    'logo_url',
    pickFirstString(obj, ['logo_url', 'logoUrl', 'logo']),
  );
}

/** Validates and extracts candidate field updates from a parsed connector JSON response. */
export function parseConnectorJsonCandidates(
  preset: EnrichmentConnectorPreset,
  payload: unknown,
  partyKind: 'person' | 'organization',
): { valid: boolean; candidates: EnrichmentExternalCandidatePreview[] } {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { valid: false, candidates: [] };
  }
  const rawObj = payload as Record<string, unknown>;
  if (hasErrorEnvelopeIndicator(rawObj)) {
    return { valid: false, candidates: [] };
  }

  // Both schemas must pass cleanly so invalid fields inside an envelope (e.g. `{ candidates: "bad" }` or `{ email: 123 }`) fail validation.
  const topFlat = zFlatCandidateObject.safeParse(payload);
  const envelope = zResponseEnvelope.safeParse(payload);
  if (!topFlat.success || !envelope.success) {
    return { valid: false, candidates: [] };
  }

  const hasRecognizedContainer = RECOGNIZED_ENVELOPE_KEYS.some((k) => Object.hasOwn(rawObj, k));
  const hasRecognizedField = RECOGNIZED_FLAT_KEYS.some((k) => Object.hasOwn(rawObj, k));
  const hasOkMarker =
    rawObj.ok === true ||
    rawObj.success === true ||
    (typeof rawObj.status === 'string' && /^(?:ok|success)$/i.test(rawObj.status.trim()));

  if (preset === 'hunter') {
    if (!Object.hasOwn(rawObj, 'data') && !Object.hasOwn(rawObj, 'candidates') && !hasRecognizedField && !hasOkMarker) {
      return { valid: false, candidates: [] };
    }
  } else if (preset === 'apollo') {
    if (
      !Object.hasOwn(rawObj, 'person') &&
      !Object.hasOwn(rawObj, 'organization') &&
      !Object.hasOwn(rawObj, 'data') &&
      !Object.hasOwn(rawObj, 'candidates') &&
      !hasRecognizedField &&
      !hasOkMarker
    ) {
      return { valid: false, candidates: [] };
    }
  } else if (!hasRecognizedContainer && !hasRecognizedField && !hasOkMarker) {
    return { valid: false, candidates: [] };
  }

  const out: EnrichmentExternalCandidatePreview[] = [];
  const seen = new Set<string>();

  if (envelope.data.candidates) {
    for (const item of envelope.data.candidates) {
      addCandidateIfValid(out, seen, partyKind, item.field, item.value);
    }
  }

  if (preset === 'hunter') {
    if (envelope.data.data) {
      extractFlatObjectCandidates(out, seen, partyKind, envelope.data.data as Record<string, unknown>);
    }
    extractFlatObjectCandidates(out, seen, partyKind, topFlat.data as Record<string, unknown>);
  } else if (preset === 'apollo') {
    if (partyKind === 'person') {
      if (envelope.data.person) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.person as Record<string, unknown>);
      }
      if (envelope.data.data) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.data as Record<string, unknown>);
      }
      if (envelope.data.candidate) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.candidate as Record<string, unknown>);
      }
      extractFlatObjectCandidates(out, seen, partyKind, topFlat.data as Record<string, unknown>);
    } else {
      // Never leak Apollo person contact fields (name/email/phone/title) into organization proposals.
      if (envelope.data.organization) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.organization as Record<string, unknown>);
      }
      if (envelope.data.person?.organization) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.person.organization as Record<string, unknown>);
      }
      if (envelope.data.data) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.data as Record<string, unknown>);
      }
      if (envelope.data.candidate) {
        extractFlatObjectCandidates(out, seen, partyKind, envelope.data.candidate as Record<string, unknown>);
      }
      extractFlatObjectCandidates(out, seen, partyKind, topFlat.data as Record<string, unknown>);
    }
  } else {
    if (envelope.data.data) {
      extractFlatObjectCandidates(out, seen, partyKind, envelope.data.data as Record<string, unknown>);
    }
    if (envelope.data.candidate) {
      extractFlatObjectCandidates(out, seen, partyKind, envelope.data.candidate as Record<string, unknown>);
    }
    extractFlatObjectCandidates(out, seen, partyKind, topFlat.data as Record<string, unknown>);
  }

  return { valid: true, candidates: out };
}

function websiteHostOf(website: string | null): string | null {
  if (!website) return null;
  try {
    const host = new URL(website).hostname.toLowerCase();
    const bare = /^www\.([^.]+\..+)$/i.exec(host);
    return bare ? bare[1]! : host;
  } catch {
    return null;
  }
}

function emailDomainOf(email: string | null): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  if (at < 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain.includes('.') ? domain : null;
}

function deriveLookupDomain(party: ConnectorExecutionContextOutput['party']): string | null {
  return party ? (websiteHostOf(party.website) ?? emailDomainOf(party.email)) : null;
}

function apolloEndpointKind(pathname: string): 'people_match' | 'organizations_enrich' | 'custom' {
  if (/\/people\/match\/?$/i.test(pathname)) return 'people_match';
  if (/\/organizations\/enrich\/?$/i.test(pathname)) return 'organizations_enrich';
  return 'custom';
}

function hunterEndpointKind(
  pathname: string,
): 'people_find' | 'companies_find' | 'domain_search' | 'account' | 'custom' {
  if (/\/people\/find\/?$/i.test(pathname)) return 'people_find';
  if (/\/companies\/find\/?$/i.test(pathname)) return 'companies_find';
  if (/\/domain-search\/?$/i.test(pathname)) return 'domain_search';
  if (/\/account\/?$/i.test(pathname)) return 'account';
  return 'custom';
}

function buildConnectorRequest(
  connector: EnrichmentConnectorSummary,
  mode: 'test' | 'lookup',
  party: ConnectorExecutionContextOutput['party'],
  secret: string | null,
): { url: string; init: GuardedRequest } | null {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  if (connector.authMode === 'bearer' && secret) {
    headers['authorization'] = `Bearer ${secret}`;
  } else if (connector.authMode === 'header' && connector.authHeaderName && secret) {
    if (ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES.has(connector.authHeaderName.toLowerCase())) {
      return null;
    }
    headers[connector.authHeaderName] = secret;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(connector.endpointUrl);
  } catch {
    return null;
  }

  if (connector.preset === 'hunter') {
    const originalOrigin = parsedUrl.origin;
    const domain = deriveLookupDomain(party);
    let kind = hunterEndpointKind(parsedUrl.pathname);

    if (mode === 'test') {
      if (kind === 'people_find' || kind === 'companies_find' || kind === 'domain_search') {
        parsedUrl.pathname = parsedUrl.pathname.replace(
          /\/(?:people\/find|companies\/find|domain-search)\/?$/i,
          '/account',
        );
        parsedUrl.searchParams.delete('domain');
        parsedUrl.searchParams.delete('email');
        parsedUrl.searchParams.delete('full_name');
        kind = 'account';
      } else if (kind === 'custom' && !parsedUrl.searchParams.has('domain') && !parsedUrl.searchParams.has('email')) {
        parsedUrl.searchParams.set('domain', 'example.com');
        parsedUrl.searchParams.set('email', 'test@example.com');
      }
    } else if (party) {
      if (party.kind === 'organization') {
        if (kind === 'people_find' || kind === 'account') {
          parsedUrl.pathname = parsedUrl.pathname.replace(/\/(?:people\/find|account)\/?$/i, '/companies/find');
          kind = 'companies_find';
        }
        if (domain && !parsedUrl.searchParams.has('domain')) {
          parsedUrl.searchParams.set('domain', domain);
        }
        if (kind === 'custom' && party.name && !parsedUrl.searchParams.has('company')) {
          parsedUrl.searchParams.set('company', party.name.slice(0, 120));
        }
      } else {
        if (kind === 'companies_find' || kind === 'domain_search' || kind === 'account') {
          parsedUrl.pathname = parsedUrl.pathname.replace(
            /\/(?:companies\/find|domain-search|account)\/?$/i,
            '/people/find',
          );
          kind = 'people_find';
        }
        if (party.email && !parsedUrl.searchParams.has('email')) {
          parsedUrl.searchParams.set('email', party.email);
        }
        if (domain && !parsedUrl.searchParams.has('domain')) {
          parsedUrl.searchParams.set('domain', domain);
        }
        if (party.name && !parsedUrl.searchParams.has('full_name')) {
          parsedUrl.searchParams.set('full_name', party.name.slice(0, 120));
        }
      }
    }

    const safeUrl = normalizePublicHttpsUrl(parsedUrl.toString());
    if (!safeUrl || safeUrl.origin !== originalOrigin) return null;
    return { url: safeUrl.toString(), init: { method: 'GET', headers } };
  }

  if (connector.preset === 'vn_registry_openapi') {
    if (hasTemplatePlaceholderInAuthority(connector.endpointUrl, parsedUrl)) {
      return null;
    }
    const rawTax = party?.taxCode ?? '';
    const pathAndSearch = `${parsedUrl.pathname}${parsedUrl.search}`;
    if (TAX_TEMPLATE_RE.test(pathAndSearch)) {
      const taxSegment = encodeURIComponent(mode === 'lookup' ? rawTax : '0100000000');
      const replaced = `${parsedUrl.origin}${pathAndSearch.replace(TAX_TEMPLATE_GLOBAL_RE, taxSegment)}`;
      const safeTemplateUrl = normalizePublicHttpsUrl(replaced);
      if (!safeTemplateUrl || safeTemplateUrl.origin !== parsedUrl.origin) return null;
      return { url: safeTemplateUrl.toString(), init: { method: 'GET', headers } };
    }
    if (mode === 'lookup' && party) {
      if (party.taxCode) parsedUrl.searchParams.set('tax_code', party.taxCode);
      if (party.name) parsedUrl.searchParams.set('name', party.name.slice(0, 120));
    }
    const safeUrl = normalizePublicHttpsUrl(parsedUrl.toString());
    if (!safeUrl) return null;
    return { url: safeUrl.toString(), init: { method: 'GET', headers } };
  }

  if (connector.preset === 'apollo') {
    const originalOrigin = parsedUrl.origin;
    const domain = deriveLookupDomain(party);
    let kind = apolloEndpointKind(parsedUrl.pathname);

    if (mode === 'lookup' && party) {
      if (party.kind === 'organization' && kind === 'people_match') {
        parsedUrl.pathname = parsedUrl.pathname.replace(/\/people\/match\/?$/i, '/organizations/enrich');
        kind = 'organizations_enrich';
      } else if (party.kind === 'person' && kind === 'organizations_enrich') {
        parsedUrl.pathname = parsedUrl.pathname.replace(/\/organizations\/enrich\/?$/i, '/people/match');
        kind = 'people_match';
      }
    }

    if (kind === 'organizations_enrich') {
      const queryDomain = mode === 'lookup' ? domain : 'example.com';
      if (queryDomain && !parsedUrl.searchParams.has('domain')) {
        parsedUrl.searchParams.set('domain', queryDomain);
      }
      const safeUrl = normalizePublicHttpsUrl(parsedUrl.toString());
      if (!safeUrl || safeUrl.origin !== originalOrigin) return null;
      return { url: safeUrl.toString(), init: { method: 'GET', headers } };
    }

    headers['content-type'] = 'application/json';
    const body =
      mode === 'test'
        ? { ping: true }
        : party?.kind === 'organization'
          ? {
              ...(domain ? { domain } : {}),
              ...(party.name ? { organization_name: party.name } : {}),
              ...(party.website ? { website: party.website } : {}),
            }
          : {
              ...(party?.email ? { email: party.email } : {}),
              ...(party?.name ? { name: party.name } : {}),
              ...(party?.companyName ? { organization_name: party.companyName } : {}),
              ...(domain ? { domain } : {}),
            };
    const safeUrl = normalizePublicHttpsUrl(parsedUrl.toString());
    if (!safeUrl || safeUrl.origin !== originalOrigin) return null;
    return {
      url: safeUrl.toString(),
      init: { method: 'POST', headers, body: Buffer.from(JSON.stringify(body), 'utf8') },
    };
  }

  // Generic HTTPS JSON webhook/endpoint.
  headers['content-type'] = 'application/json';
  const body =
    mode === 'test'
      ? { version: 1, mode: 'test' }
      : {
          version: 1,
          mode: 'lookup',
          party: party
            ? {
                id: party.id,
                kind: party.kind,
                name: party.name,
                email: party.email,
                phone: party.phone,
                website: party.website,
                taxCode: party.taxCode,
                companyName: party.companyName,
              }
            : null,
        };
  const safeUrl = normalizePublicHttpsUrl(parsedUrl.toString());
  if (!safeUrl) return null;
  return {
    url: safeUrl.toString(),
    init: { method: 'POST', headers, body: Buffer.from(JSON.stringify(body), 'utf8') },
  };
}

function classifyHttpFailure(status: number): { status: EnrichmentConnectorTestStatus; errorCode: string } {
  if (status === 401 || status === 403) return { status: 'auth_error', errorCode: `HTTP_${status}` };
  if (status === 429) return { status: 'rate_limited', errorCode: 'HTTP_429' };
  if (status >= 300 && status < 400) return { status: 'blocked', errorCode: 'REDIRECT_BLOCKED' };
  return { status: 'http_error', errorCode: `HTTP_${status}` };
}

function classifyEgressFailure(error: unknown): { status: EnrichmentConnectorTestStatus; errorCode: string } {
  if (error instanceof EgressError) {
    if (error.code === 'timeout') return { status: 'timeout', errorCode: 'TIMEOUT' };
    if (error.code === 'too_large') return { status: 'invalid_response', errorCode: 'RESPONSE_TOO_LARGE' };
    if (error.code === 'redirects') return { status: 'blocked', errorCode: 'REDIRECT_BLOCKED' };
    if (error.code === 'blocked' || error.code === 'invalid_url') {
      return { status: 'blocked', errorCode: 'SSRF_BLOCKED' };
    }
    return { status: 'network_error', errorCode: 'NETWORK_ERROR' };
  }
  return { status: 'network_error', errorCode: 'NETWORK_ERROR' };
}

function filterRedundantPartyCandidates(
  candidates: readonly EnrichmentExternalCandidatePreview[],
  party: ConnectorExecutionContextOutput['party'],
): EnrichmentExternalCandidatePreview[] {
  if (!party) return [...candidates];
  return candidates.filter((c) => {
    if (c.field === 'name' && party.name.trim().toLowerCase() === c.value.trim().toLowerCase()) return false;
    if (c.field === 'email' && party.email?.trim().toLowerCase() === c.value.trim().toLowerCase()) return false;
    if (c.field === 'phone' && party.phone?.trim() === c.value.trim()) return false;
    if (c.field === 'tax_code' && party.taxCode === c.value) return false;
    if (c.field === 'website' && party.website?.trim().toLowerCase() === c.value.trim().toLowerCase()) return false;
    return true;
  });
}

export interface EnrichmentConnectorService {
  upsert(call: ConnectorCallContext, input: CrmEnrichmentConnectorUpsertInput): Promise<EnrichmentConnectorSummary>;
  test(call: ConnectorCallContext, connectorId: string): Promise<CrmEnrichmentConnectorTestOutput>;
  lookup(call: ConnectorCallContext, input: CrmEnrichmentConnectorLookupInput): Promise<CrmEnrichmentConnectorLookupOutput>;
}

export function createEnrichmentConnectorService(
  options: EnrichmentConnectorServiceOptions = {},
): EnrichmentConnectorService {
  const runRequest = options.request ?? guardedRequest;
  const resolve = options.resolve;
  const timeoutMs = Math.min(Math.max(500, options.timeoutMs ?? CONNECTOR_TIMEOUT_MS), CONNECTOR_TIMEOUT_MS);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? CONNECTOR_MAX_BYTES), CONNECTOR_MAX_BYTES);
  const now = options.now ?? Date.now;
  const perUser = new RateLimiter({ perMinute: options.perUserPerMinute ?? 20, maxKeys: 10_000, now });
  const perOrg = new RateLimiter({ perMinute: options.perOrgPerMinute ?? 60, maxKeys: 5_000, now });

  async function executeExternalCall(
    call: ConnectorCallContext,
    execContext: ConnectorExecutionContextOutput,
    mode: 'test' | 'lookup',
  ): Promise<{
    status: EnrichmentConnectorTestStatus;
    httpStatus: number | null;
    errorCode: string | null;
    candidates: EnrichmentExternalCandidatePreview[];
  }> {
    const { connector, sealedCredential, party } = execContext;

    const parsedBaseUrl = normalizePublicHttpsUrl(connector.endpointUrl);
    if (
      !parsedBaseUrl ||
      hasCredentialQueryParam(parsedBaseUrl) ||
      hasTemplatePlaceholderInAuthority(connector.endpointUrl, parsedBaseUrl)
    ) {
      return { status: 'blocked', httpStatus: null, errorCode: 'SSRF_BLOCKED', candidates: [] };
    }
    if (
      connector.authMode === 'header' &&
      (!connector.authHeaderName ||
        !ENRICHMENT_CONNECTOR_AUTH_HEADER_RE.test(connector.authHeaderName) ||
        ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES.has(connector.authHeaderName.toLowerCase()))
    ) {
      return { status: 'blocked', httpStatus: null, errorCode: 'SSRF_BLOCKED', candidates: [] };
    }
    if (
      connector.preset === 'vn_registry_openapi' &&
      mode === 'lookup' &&
      TAX_TEMPLATE_RE.test(`${parsedBaseUrl.pathname}${parsedBaseUrl.search}`) &&
      !party?.taxCode
    ) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Hồ sơ này chưa có mã số thuế để tra cứu theo mẫu URL đã cấu hình',
      );
    }
    if (
      connector.preset === 'apollo' &&
      mode === 'lookup' &&
      party?.kind === 'organization' &&
      apolloEndpointKind(parsedBaseUrl.pathname) !== 'custom' &&
      !deriveLookupDomain(party) &&
      !parsedBaseUrl.searchParams.has('domain')
    ) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Hồ sơ doanh nghiệp chưa có website hoặc email tên miền để tra cứu qua Apollo',
      );
    }
    if (
      connector.preset === 'hunter' &&
      mode === 'lookup' &&
      party?.kind === 'organization' &&
      hunterEndpointKind(parsedBaseUrl.pathname) !== 'custom' &&
      !deriveLookupDomain(party) &&
      !parsedBaseUrl.searchParams.has('domain')
    ) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Hồ sơ doanh nghiệp chưa có website hoặc email tên miền để tra cứu qua Hunter',
      );
    }
    if (!perUser.take(`${call.orgId}:${call.actor.userId}`).allowed || !perOrg.take(call.orgId).allowed) {
      return { status: 'rate_limited', httpStatus: null, errorCode: 'RATE_LIMITED', candidates: [] };
    }

    let secret: string | null = null;
    if (connector.authMode !== 'none') {
      if (!sealedCredential) {
        throw new DomainError(
          'ENRICHMENT_CONNECTOR_SECRET_REQUIRED',
          422,
          'Trình kết nối thiếu API key được mã hóa; hãy cấu hình lại API key',
        );
      }
      const broker = assertBrokerConfigured(call.broker);
      secret = broker.open(
        {
          keyId: sealedCredential.keyId,
          envelope: Buffer.from(sealedCredential.envelope, 'base64'),
        },
        {
          orgId: call.orgId,
          provider: CONNECTOR_BINDING_PROVIDER,
          externalAccountId: connector.id,
        },
      );
    }

    const req = buildConnectorRequest(connector, mode, party, secret);
    if (!req) {
      return { status: 'blocked', httpStatus: null, errorCode: 'SSRF_BLOCKED', candidates: [] };
    }

    const egressOptions: EgressOptions = {
      httpsOnly: true,
      maxRedirects: 0,
      timeoutMs,
      maxBytes,
      overLimit: 'fail',
      accept: 'application/json',
      ...(resolve ? { resolve } : {}),
    };

    let response;
    try {
      response = await runRequest(req.url, req.init, egressOptions);
    } catch (error: unknown) {
      const failure = classifyEgressFailure(error);
      return { status: failure.status, httpStatus: null, errorCode: failure.errorCode, candidates: [] };
    }

    if (response.status < 200 || response.status >= 300) {
      const failure = classifyHttpFailure(response.status);
      return { status: failure.status, httpStatus: response.status, errorCode: failure.errorCode, candidates: [] };
    }

    if (response.body.byteLength > maxBytes) {
      return {
        status: 'invalid_response',
        httpStatus: response.status,
        errorCode: 'RESPONSE_TOO_LARGE',
        candidates: [],
      };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(response.body));
    } catch {
      return {
        status: 'invalid_response',
        httpStatus: response.status,
        errorCode: 'INVALID_JSON',
        candidates: [],
      };
    }

    const mapped = parseConnectorJsonCandidates(connector.preset, parsedJson, party?.kind ?? 'organization');
    if (!mapped.valid) {
      return {
        status: 'invalid_response',
        httpStatus: response.status,
        errorCode: 'INVALID_SCHEMA',
        candidates: [],
      };
    }

    return {
      status: 'ok',
      httpStatus: response.status,
      errorCode: null,
      candidates: mode === 'lookup' ? filterRedundantPartyCandidates(mapped.candidates, party) : mapped.candidates,
    };
  }

  return {
    async upsert(call, input): Promise<EnrichmentConnectorSummary> {
      const endpointUrl = assertPublicConnectorUrl(input.endpointUrl);
      const connectorId = (input.id ?? randomUUID()).toLowerCase();
      let sealedCredential: CrmEnrichmentConnectorUpsertCommand['sealedCredential'];

      if (input.authMode !== 'none') {
        if (input.apiKey !== undefined) {
          const cleanKey = input.apiKey.trim();
          if (/[\p{Cc}]/u.test(cleanKey)) {
            throw new DomainError('VALIDATION', 422, 'API key không được chứa ký tự điều khiển');
          }
          const broker = assertBrokerConfigured(call.broker);
          const sealed = broker.seal(cleanKey, {
            orgId: call.orgId,
            provider: CONNECTOR_BINDING_PROVIDER,
            externalAccountId: connectorId,
          });
          sealedCredential = {
            keyId: sealed.keyId,
            envelope: sealed.envelope.toString('base64'),
            maskedKeySuffix: maskApiKeySuffix(cleanKey),
          };
        } else if (!input.id) {
          assertBrokerConfigured(call.broker);
        }
      }

      const commandInput: CrmEnrichmentConnectorUpsertCommand = {
        id: connectorId,
        preset: input.preset,
        name: input.name,
        endpointUrl,
        authMode: input.authMode,
        ...(input.authHeaderName !== undefined ? { authHeaderName: input.authHeaderName } : {}),
        enabled: input.enabled,
        ...(sealedCredential ? { sealedCredential } : {}),
      };

      return call.runtime.execute<EnrichmentConnectorSummary>('crm.enrichment.connector.upsert', commandInput, {
        actor: call.actor,
        orgId: call.orgId,
      });
    },

    async test(call, connectorId): Promise<CrmEnrichmentConnectorTestOutput> {
      const execContext = await call.runtime.query<ConnectorExecutionContextOutput>(
        'crm.enrichment.connector.execution_context',
        { connectorId, mode: 'test' },
        { actor: call.actor, orgId: call.orgId },
      );

      const outcome = await executeExternalCall(call, execContext, 'test');

      if (outcome.status === 'rate_limited' && outcome.httpStatus === null) {
        return {
          connectorId: execContext.connector.id,
          status: outcome.status,
          httpStatus: null,
          errorCode: outcome.errorCode,
          testedAt: new Date(now()).toISOString(),
          candidateCount: 0,
        };
      }

      const recorded = await call.runtime.execute<{
        connectorId: string;
        status: EnrichmentConnectorTestStatus;
        testedAt: string;
      }>(
        'crm.enrichment.connector.record_test',
        {
          connectorId: execContext.connector.id,
          status: outcome.status,
          errorCode: outcome.errorCode,
          expectedUpdatedAt: execContext.connector.updatedAt,
        },
        { actor: call.actor, orgId: call.orgId },
      );

      return {
        connectorId: execContext.connector.id,
        status: recorded.status,
        httpStatus: outcome.httpStatus,
        errorCode: outcome.errorCode,
        testedAt: recorded.testedAt,
        candidateCount: outcome.candidates.length,
      };
    },

    async lookup(call, input): Promise<CrmEnrichmentConnectorLookupOutput> {
      const execContext = await call.runtime.query<ConnectorExecutionContextOutput>(
        'crm.enrichment.connector.execution_context',
        { connectorId: input.connectorId, mode: 'lookup', partyId: input.partyId },
        { actor: call.actor, orgId: call.orgId },
      );

      const outcome = await executeExternalCall(call, execContext, 'lookup');
      if (outcome.status !== 'ok' || !input.stageProposals || outcome.candidates.length === 0) {
        return {
          connectorId: execContext.connector.id,
          partyId: execContext.party!.id,
          status: outcome.status,
          httpStatus: outcome.httpStatus,
          errorCode: outcome.errorCode,
          candidates: outcome.candidates,
          stagedCount: 0,
          deduplicatedCount: 0,
          stagedProposals: [],
        };
      }

      const staged = await call.runtime.execute<CrmEnrichmentExternalProposalStageOutput>(
        'crm.enrichment.external_proposal.stage',
        {
          partyId: execContext.party!.id,
          connectorId: execContext.connector.id,
          sourceLabel: execContext.connector.name,
          candidates: outcome.candidates.map((c) => ({
            field: c.field,
            proposedValue: c.value,
          })),
        },
        { actor: call.actor, orgId: call.orgId },
      );

      return {
        connectorId: execContext.connector.id,
        partyId: execContext.party!.id,
        status: outcome.status,
        httpStatus: outcome.httpStatus,
        errorCode: outcome.errorCode,
        candidates: outcome.candidates,
        stagedCount: staged.stagedCount,
        deduplicatedCount: staged.deduplicatedCount,
        stagedProposals: staged.items,
      };
    },
  };
}
