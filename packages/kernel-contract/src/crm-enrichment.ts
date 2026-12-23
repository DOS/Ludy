// SPDX-License-Identifier: AGPL-3.0-only
// CRM Data Enrichment Coverage dashboard & PDPL-compliant first-party + public B2B enricher (#8943):
// - 100% single-tenant (org_id-scoped, RLS enforced); zero cross-tenant pooling, zero scraped personal data.
// - Two lawful sources: first-party internal signals and opt-in public B2B lookups (Vietnam MST + HTTPS website metadata).
// - Human-approved batch apply through Runtime.execute(), respecting verified_at protection.
import { z } from 'zod';
import { zPartyKind } from './contacts.ts';
import { zId } from './schemas.ts';

export const ENRICHMENT_CONTACT_PROPERTIES = [
  'email',
  'phone',
  'company',
  'job_title',
  'tax_code',
  'address',
  'website',
] as const;
export type EnrichmentContactProperty = (typeof ENRICHMENT_CONTACT_PROPERTIES)[number];

export const ENRICHMENT_COMPANY_PROPERTIES = [
  'website',
  'tax_code',
  'address',
  'email',
  'phone',
] as const;
export type EnrichmentCompanyProperty = (typeof ENRICHMENT_COMPANY_PROPERTIES)[number];

export const ENRICHMENT_FIELDS = [
  'email',
  'phone',
  'company',
  'job_title',
  'tax_code',
  'address',
  'website',
] as const;
export type EnrichmentField = (typeof ENRICHMENT_FIELDS)[number];

export const ENRICHMENT_SOURCES = [
  'email_sender',
  'whatsapp_sender',
  'email_signature',
  'quote',
  'booking',
  'conversation_message',
  'company_domain',
  'company_tax_code',
  'vietnam_mst_lookup',
  'public_website',
] as const;
export type EnrichmentSource = (typeof ENRICHMENT_SOURCES)[number];

export const ENRICHMENT_WEBSITE_STATUSES = [
  'reachable',
  'http_error',
  'timeout',
  'blocked',
  'too_large',
  'redirect_blocked',
  'not_html',
  'rate_limited',
  'network_error',
] as const;
export type EnrichmentWebsiteStatus = (typeof ENRICHMENT_WEBSITE_STATUSES)[number];

export const ENRICHMENT_AI_STATES = [
  'ok',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type EnrichmentAiState = (typeof ENRICHMENT_AI_STATES)[number];

export const ENRICHMENT_PREVIEW_MAX_PARTIES = 50;
export const ENRICHMENT_APPLY_MAX_ITEMS = 50;
export const ENRICHMENT_SOURCE_LABEL_MAX = 160;

export const zEnrichmentPropertyCoverage = z.strictObject({
  property: z.enum(ENRICHMENT_FIELDS),
  filled: z.number().int().min(0),
  total: z.number().int().min(0),
  fillRatePct: z.number().min(0).max(100),
  enrichable: z.number().int().min(0),
});
export type EnrichmentPropertyCoverage = z.infer<typeof zEnrichmentPropertyCoverage>;

export const zEnrichmentSegmentCoverage = z.strictObject({
  analyzed: z.number().int().min(0),
  withAvailableEnrichment: z.number().int().min(0),
  matchRatePct: z.number().min(0).max(100),
  properties: z.array(zEnrichmentPropertyCoverage),
});
export type EnrichmentSegmentCoverage = z.infer<typeof zEnrichmentSegmentCoverage>;

export const zEnrichmentAttribution = z.strictObject({
  enrichedContactsWithQualifiedLeads: z.number().int().min(0),
  enrichedContactsWithOpenDeals: z.number().int().min(0),
  enrichedContactsWithWonDeals: z.number().int().min(0),
  enrichedCompaniesWithOpenDeals: z.number().int().min(0),
  enrichedCompaniesWithWonDeals: z.number().int().min(0),
  enrichedTotalWithDeals: z.number().int().min(0),
  enrichedTotalWithWonDeals: z.number().int().min(0),
});
export type EnrichmentAttribution = z.infer<typeof zEnrichmentAttribution>;

export const zCrmEnrichmentCoverageOutput = z.strictObject({
  contacts: zEnrichmentSegmentCoverage,
  companies: zEnrichmentSegmentCoverage,
  attribution: zEnrichmentAttribution,
  taxLookupEnabled: z.boolean(),
});
export type CrmEnrichmentCoverageOutput = z.infer<typeof zCrmEnrichmentCoverageOutput>;

export const zCrmEnrichmentPreviewInput = z.strictObject({
  kind: z.enum(['all', 'person', 'organization']).default('all'),
  limit: z.number().int().min(1).max(ENRICHMENT_PREVIEW_MAX_PARTIES).default(25),
  includeTaxLookup: z.boolean().default(false),
  includeAiSignature: z.boolean().default(false),
  partyId: zId.optional(),
});
export type CrmEnrichmentPreviewInput = z.infer<typeof zCrmEnrichmentPreviewInput>;

export const zCrmEnrichmentCandidate = z.strictObject({
  id: z.string().min(1).max(160),
  partyId: zId,
  partyKind: zPartyKind,
  partyName: z.string().max(300),
  partyVersion: z.number().int().min(1),
  field: z.enum(ENRICHMENT_FIELDS),
  source: z.enum(ENRICHMENT_SOURCES),
  sourceLabel: z.string().max(ENRICHMENT_SOURCE_LABEL_MAX),
  currentValue: z.string().max(1000).nullable(),
  proposedValue: z.string().min(1).max(1000),
  proposedLabel: z.string().max(300).nullable().optional(),
  createCompany: z.boolean().optional(),
  refinedByAi: z.boolean().optional(),
  isHumanVerified: z.boolean(),
  tainted: z.literal(true),
});
export type CrmEnrichmentCandidate = z.infer<typeof zCrmEnrichmentCandidate>;

export const zCrmEnrichmentPreviewOutput = z.strictObject({
  items: z.array(zCrmEnrichmentCandidate),
  partiesScanned: z.number().int().min(0),
  taxLookupEnabled: z.boolean(),
  taxLookupApplied: z.boolean(),
  taxLookupStopReason: z.enum(['rate_limit', 'unavailable', 'disabled']).nullable().optional(),
  aiSignatureState: z.enum(ENRICHMENT_AI_STATES).nullable().optional(),
  aiSignatureApplied: z.boolean().optional(),
});
export type CrmEnrichmentPreviewOutput = z.infer<typeof zCrmEnrichmentPreviewOutput>;

export const zCrmEnrichmentSignatureInput = z.strictObject({
  kind: z.enum(['all', 'person', 'organization']).default('all'),
  limit: z.number().int().min(1).max(10).default(5),
  partyId: zId.optional(),
  partyIds: z.array(zId).max(ENRICHMENT_PREVIEW_MAX_PARTIES).optional(),
});
export type CrmEnrichmentSignatureInput = z.infer<typeof zCrmEnrichmentSignatureInput>;

export const zCrmEnrichmentSignatureOutput = z.strictObject({
  ai: z.enum(ENRICHMENT_AI_STATES),
  items: z.array(zCrmEnrichmentCandidate),
  partiesScanned: z.number().int().min(0),
  tainted: z.literal(true),
});
export type CrmEnrichmentSignatureOutput = z.infer<typeof zCrmEnrichmentSignatureOutput>;

export const zCrmEnrichmentWebsiteProbeInput = z.strictObject({
  url: z.string().trim().min(1).max(500),
  partyId: zId.optional(),
});
export type CrmEnrichmentWebsiteProbeInput = z.infer<typeof zCrmEnrichmentWebsiteProbeInput>;

export const zCrmEnrichmentWebsiteProbeOutput = z.strictObject({
  normalizedUrl: z.string().max(512),
  domain: z.string().max(255),
  domainStatus: z.enum(ENRICHMENT_WEBSITE_STATUSES),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  title: z.string().max(160).nullable(),
  siteName: z.string().max(120).nullable(),
  description: z.string().max(300).nullable(),
  logoUrl: z.string().max(512).nullable(),
  probedAt: z.string(),
});
export type CrmEnrichmentWebsiteProbeOutput = z.infer<typeof zCrmEnrichmentWebsiteProbeOutput>;

export const zCrmEnrichmentApplyItem = z.strictObject({
  partyId: zId,
  expectedVersion: z.number().int().min(1),
  field: z.enum(ENRICHMENT_FIELDS),
  value: z.string().trim().min(1).max(1000),
  source: z.enum(ENRICHMENT_SOURCES),
  confirmOverwriteVerified: z.boolean().optional(),
  createCompany: z.boolean().optional(),
});
export type CrmEnrichmentApplyItem = z.infer<typeof zCrmEnrichmentApplyItem>;

export const zCrmEnrichmentApplyInput = z.strictObject({
  items: z.array(zCrmEnrichmentApplyItem).min(1).max(ENRICHMENT_APPLY_MAX_ITEMS),
});
export type CrmEnrichmentApplyInput = z.infer<typeof zCrmEnrichmentApplyInput>;

export const zCrmEnrichmentApplyRpcInput = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(128),
  items: z.array(zCrmEnrichmentApplyItem).min(1).max(ENRICHMENT_APPLY_MAX_ITEMS),
});
export type CrmEnrichmentApplyRpcInput = z.infer<typeof zCrmEnrichmentApplyRpcInput>;

export const zCrmEnrichmentApplyOutput = z.strictObject({
  appliedCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  updatedParties: z.array(
    z.strictObject({
      partyId: zId,
      version: z.number().int().min(1),
      appliedFields: z.array(z.enum(ENRICHMENT_FIELDS)),
    }),
  ),
});
export type CrmEnrichmentApplyOutput = z.infer<typeof zCrmEnrichmentApplyOutput>;

export const zCrmEnrichmentDyHintPriority = z.strictObject({
  property: z.enum(ENRICHMENT_FIELDS),
  reason: z.string().max(220),
});
export type CrmEnrichmentDyHintPriority = z.infer<typeof zCrmEnrichmentDyHintPriority>;

export const zCrmEnrichmentDyHintOutput = z.strictObject({
  ai: z.enum(ENRICHMENT_AI_STATES),
  summary: z.string().max(320).nullable(),
  priorities: z.array(zCrmEnrichmentDyHintPriority).max(4),
  tainted: z.literal(true),
});
export type CrmEnrichmentDyHintOutput = z.infer<typeof zCrmEnrichmentDyHintOutput>;

// -------------------------------------------------------------------------------------------------------------
// Slices E1 & E2 (#9083): Company MST Operating-Status Monitor & Bounced/Suppressed Email Risk Shield.
// -------------------------------------------------------------------------------------------------------------

export const MST_OPERATING_STATUSES = ['active', 'suspended', 'abandoned', 'inactive', 'unknown'] as const;
export type MstOperatingStatus = (typeof MST_OPERATING_STATUSES)[number];

export const HYGIENE_EMAIL_SUPPRESSION_REASONS = [
  'hard_bounce',
  'complaint',
  'unsubscribe_all',
  'manual',
  'provider',
  'erasure',
] as const;
export type HygieneEmailSuppressionReason = (typeof HYGIENE_EMAIL_SUPPRESSION_REASONS)[number];

export const MX_HEALTH_STATUSES = ['unchecked', 'valid', 'no_mx', 'invalid_domain', 'unavailable'] as const;
export type MxHealthStatus = (typeof MX_HEALTH_STATUSES)[number];

const ABANDONED_MST_STATUS_RE = /\b(?:bo tron|bo dia chi|(?:khong|ngung) hoat dong tai dia chi|abandoned)\b/;
const SUSPENDED_MST_STATUS_RE = /\b(?:tam ngung|suspended|paused)\b/;
const INACTIVE_MST_STATUS_RE =
  /\b(?:ngung hoat dong|nghi kinh doanh|giai the|cham dut|dong ma so thue|dong mst|khoa mst|khong hoat dong|thu hoi|inactive|closed|dissolved|ceased|revoked)\b/;
const ACTIVE_MST_STATUS_RE = /\b(?:dang hoat dong|hoat dong|active|operating)\b/;

function foldHygieneAsciiLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Classifies a tax registry operating-status string into canonical E1 risk categories. */
export function classifyMstOperatingStatus(statusText: string | null | undefined): MstOperatingStatus {
  if (!statusText) return 'unknown';
  const folded = foldHygieneAsciiLower(statusText);
  if (!folded) return 'unknown';
  if (ABANDONED_MST_STATUS_RE.test(folded)) return 'abandoned';
  if (SUSPENDED_MST_STATUS_RE.test(folded)) return 'suspended';
  if (INACTIVE_MST_STATUS_RE.test(folded)) return 'inactive';
  if (ACTIVE_MST_STATUS_RE.test(folded)) return 'active';
  return 'unknown';
}

/** Returns true when a company's MST operating status signals compliance/billing risk. */
export function isMstRiskStatus(status: MstOperatingStatus): boolean {
  return status === 'abandoned' || status === 'suspended' || status === 'inactive';
}

/** Normalizes street addresses for case-, accent-, and punctuation-insensitive drift comparison. */
export function normalizeAddressForComparison(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[.,;:/\\()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Returns true when both stored and tax-registered addresses are non-empty and materially differ. */
export function hasMstAddressDrift(
  storedAddress: string | null | undefined,
  registeredAddress: string | null | undefined,
): boolean {
  const stored = normalizeAddressForComparison(storedAddress);
  const registered = normalizeAddressForComparison(registeredAddress);
  return stored !== '' && registered !== '' && stored !== registered;
}

export const zEmailRiskWarning = z.strictObject({
  partyId: zId,
  partyKind: zPartyKind,
  partyName: z.string().max(300),
  partyVersion: z.number().int().min(1),
  email: z.string().max(254),
  suppressed: z.boolean(),
  suppressionScope: z.enum(['all', 'marketing', 'followup']).nullable(),
  suppressionReason: z.enum(HYGIENE_EMAIL_SUPPRESSION_REASONS).nullable(),
  suppressedAt: z.iso.datetime({ offset: true }).nullable(),
  mxStatus: z.enum(MX_HEALTH_STATUSES),
  hasOpenDeal: z.boolean(),
  hasSentQuote: z.boolean(),
  latestDealId: zId.nullable(),
});
export type EmailRiskWarning = z.infer<typeof zEmailRiskWarning>;

export const zMstRiskWarning = z.strictObject({
  partyId: zId,
  partyKind: z.literal('organization'),
  partyName: z.string().max(300),
  partyVersion: z.number().int().min(1),
  taxCode: z.string().max(40),
  cacheId: zId,
  mstStatus: z.enum(MST_OPERATING_STATUSES),
  statusText: z.string().max(200).nullable(),
  storedAddress: z.string().max(500).nullable(),
  registeredAddress: z.string().max(500).nullable(),
  addressDrifted: z.boolean(),
  fetchedAt: z.iso.datetime({ offset: true }),
  hasOpenDeal: z.boolean(),
  hasSentQuote: z.boolean(),
  latestDealId: zId.nullable(),
});
export type MstRiskWarning = z.infer<typeof zMstRiskWarning>;

export const zCrmHygieneSummaryInput = z.strictObject({
  includeTaxLookup: z.boolean().default(false),
  limit: z.number().int().min(1).max(ENRICHMENT_PREVIEW_MAX_PARTIES).default(25),
});
export type CrmHygieneSummaryInput = z.infer<typeof zCrmHygieneSummaryInput>;

export const zCrmHygieneSummaryOutput = z.strictObject({
  bouncedEmails: z.array(zEmailRiskWarning),
  mstRisks: z.array(zMstRiskWarning),
  summary: z.strictObject({
    bouncedCount: z.number().int().min(0),
    mstRiskCount: z.number().int().min(0),
    mstAddressDriftCount: z.number().int().min(0),
    impactedOpenDeals: z.number().int().min(0),
  }),
  taxLookupEnabled: z.boolean(),
  taxLookupApplied: z.boolean(),
  taxLookupStopReason: z.enum(['rate_limit', 'unavailable', 'disabled']).nullable().optional(),
});
export type CrmHygieneSummaryOutput = z.infer<typeof zCrmHygieneSummaryOutput>;

export const zCrmPartyHygieneInput = z.strictObject({
  partyId: zId,
  email: z.string().trim().max(254).optional(),
  checkMx: z.boolean().default(false),
});
export type CrmPartyHygieneInput = z.infer<typeof zCrmPartyHygieneInput>;

export const zCrmPartyHygieneOutput = z.strictObject({
  partyId: zId,
  partyVersion: z.number().int().min(1).nullable(),
  emailRisk: zEmailRiskWarning.nullable(),
  mstRisk: zMstRiskWarning.nullable(),
  checkedEmail: z.string().max(254).nullable(),
  mxStatus: z.enum(MX_HEALTH_STATUSES),
  taxLookupEnabled: z.boolean(),
});
export type CrmPartyHygieneOutput = z.infer<typeof zCrmPartyHygieneOutput>;

export const zCrmHygieneBatchInput = z.strictObject({
  partyIds: z.array(zId).max(100),
});
export type CrmHygieneBatchInput = z.infer<typeof zCrmHygieneBatchInput>;

export const zCrmHygieneBatchItem = z.strictObject({
  partyId: zId,
  emailRisk: zEmailRiskWarning.nullable(),
  mstRisk: zMstRiskWarning.nullable(),
});
export type CrmHygieneBatchItem = z.infer<typeof zCrmHygieneBatchItem>;

export const zCrmHygieneBatchOutput = z.strictObject({
  items: z.array(zCrmHygieneBatchItem),
});
export type CrmHygieneBatchOutput = z.infer<typeof zCrmHygieneBatchOutput>;

// -------------------------------------------------------------------------------------------------------------
// BYO external enrichment connectors & MCP external proposal hook (#9548):
// - 100% AGPL OSS vendor-neutral presets (generic HTTPS JSON, Hunter, Apollo, Vietnam business registry OpenAPI).
// - Zero hardcoded vendor keys or private/DOS URLs; org secrets sealed via CredentialBroker and never returned plaintext.
// - Outbound lookups and MCP staging land strictly in ludy_crm.enrichment_external_proposal for explicit human review.
// -------------------------------------------------------------------------------------------------------------

export const ENRICHMENT_CONNECTOR_PRESETS = [
  'generic_https_json',
  'hunter',
  'apollo',
  'vn_registry_openapi',
] as const;
export type EnrichmentConnectorPreset = (typeof ENRICHMENT_CONNECTOR_PRESETS)[number];

export const ENRICHMENT_CONNECTOR_AUTH_MODES = ['bearer', 'header', 'none'] as const;
export type EnrichmentConnectorAuthMode = (typeof ENRICHMENT_CONNECTOR_AUTH_MODES)[number];

export const ENRICHMENT_CONNECTOR_TEST_STATUSES = [
  'untested',
  'ok',
  'auth_error',
  'http_error',
  'timeout',
  'blocked',
  'invalid_response',
  'network_error',
  'rate_limited',
] as const;
export type EnrichmentConnectorTestStatus = (typeof ENRICHMENT_CONNECTOR_TEST_STATUSES)[number];

export const ENRICHMENT_EXTERNAL_PROPOSAL_SOURCES = ['byo_connector', 'mcp_external'] as const;
export type EnrichmentExternalProposalSource = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_SOURCES)[number];

export const ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS = [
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
] as const;
export type EnrichmentExternalProposalField = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS)[number];

export const ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES = ['pending', 'applied', 'dismissed'] as const;
export type EnrichmentExternalProposalStatus = (typeof ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES)[number];

export const ENRICHMENT_CONNECTORS_ORG_MAX = 20;
export const ENRICHMENT_CONNECTOR_NAME_MAX = 80;
export const ENRICHMENT_CONNECTOR_URL_MAX = 512;
export const ENRICHMENT_CONNECTOR_KEY_MAX = 1024;
export const ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX = 1000;
export const ENRICHMENT_EXTERNAL_PROPOSAL_STAGE_MAX = 10;

export const ENRICHMENT_CONNECTOR_BINDING_PROVIDER = 'crm.enrichment_connector';
export const ENRICHMENT_CONNECTOR_AUTH_HEADER_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
export const ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'cookie',
  'set-cookie',
]);

export interface EnrichmentConnectorPresetTemplate {
  readonly preset: EnrichmentConnectorPreset;
  readonly defaultEndpointUrl: string;
  readonly defaultAuthMode: EnrichmentConnectorAuthMode;
  readonly defaultAuthHeaderName: string | null;
}

export const ENRICHMENT_CONNECTOR_PRESET_TEMPLATES: Readonly<Record<EnrichmentConnectorPreset, EnrichmentConnectorPresetTemplate>> = {
  generic_https_json: {
    preset: 'generic_https_json',
    defaultEndpointUrl: '',
    defaultAuthMode: 'bearer',
    defaultAuthHeaderName: null,
  },
  hunter: {
    preset: 'hunter',
    defaultEndpointUrl: 'https://api.hunter.io/v2/people/find',
    defaultAuthMode: 'header',
    defaultAuthHeaderName: 'X-API-KEY',
  },
  apollo: {
    preset: 'apollo',
    defaultEndpointUrl: 'https://api.apollo.io/api/v1/people/match',
    defaultAuthMode: 'header',
    defaultAuthHeaderName: 'X-Api-Key',
  },
  vn_registry_openapi: {
    preset: 'vn_registry_openapi',
    defaultEndpointUrl: '',
    defaultAuthMode: 'none',
    defaultAuthHeaderName: null,
  },
};

const zConnectorEndpointUrl = z
  .string()
  .trim()
  .min(8)
  .max(ENRICHMENT_CONNECTOR_URL_MAX)
  .refine((u) => /^https:\/\/[^\s]+$/i.test(u), {
    message: 'Endpoint must use public HTTPS without whitespace',
  });

const zConnectorAuthHeaderName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((h) => ENRICHMENT_CONNECTOR_AUTH_HEADER_RE.test(h), {
    message: 'Invalid HTTP header name',
  })
  .refine((h) => !ENRICHMENT_CONNECTOR_FORBIDDEN_HEADER_NAMES.has(h.toLowerCase()), {
    message: 'Protected HTTP header name is not allowed',
  });

export const zEnrichmentConnectorSummary = z.strictObject({
  id: zId,
  preset: z.enum(ENRICHMENT_CONNECTOR_PRESETS),
  name: z.string().min(1).max(ENRICHMENT_CONNECTOR_NAME_MAX),
  endpointUrl: z.string().max(ENRICHMENT_CONNECTOR_URL_MAX),
  authMode: z.enum(ENRICHMENT_CONNECTOR_AUTH_MODES),
  authHeaderName: z.string().max(64).nullable(),
  maskedKeySuffix: z.string().max(12).nullable(),
  hasSecret: z.boolean(),
  enabled: z.boolean(),
  lastTestedAt: z.iso.datetime({ offset: true }).nullable(),
  lastTestStatus: z.enum(ENRICHMENT_CONNECTOR_TEST_STATUSES),
  lastErrorCode: z.string().max(64).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EnrichmentConnectorSummary = z.infer<typeof zEnrichmentConnectorSummary>;

export const zCrmEnrichmentConnectorListOutput = z.strictObject({
  sealingAvailable: z.boolean(),
  items: z.array(zEnrichmentConnectorSummary),
});
export type CrmEnrichmentConnectorListOutput = z.infer<typeof zCrmEnrichmentConnectorListOutput>;

export const zCrmEnrichmentConnectorUpsertInput = z
  .strictObject({
    id: zId.optional(),
    preset: z.enum(ENRICHMENT_CONNECTOR_PRESETS),
    name: z.string().trim().min(1).max(ENRICHMENT_CONNECTOR_NAME_MAX),
    endpointUrl: zConnectorEndpointUrl,
    authMode: z.enum(ENRICHMENT_CONNECTOR_AUTH_MODES),
    authHeaderName: zConnectorAuthHeaderName.nullable().optional(),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(ENRICHMENT_CONNECTOR_KEY_MAX)
      .refine((k) => !/[\p{Cc}]/u.test(k), {
        message: 'API key must not contain control characters',
      })
      .optional(),
    enabled: z.boolean().default(true),
  })
  .superRefine((val, ctx) => {
    if (val.authMode === 'header' && (!val.authHeaderName || val.authHeaderName.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['authHeaderName'],
        message: 'Header name is required when authMode is header',
      });
    }
    if (val.authMode !== 'header' && val.authHeaderName !== undefined && val.authHeaderName !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['authHeaderName'],
        message: 'Header name is only used when authMode is header',
      });
    }
    if (!val.id && val.authMode !== 'none' && (!val.apiKey || val.apiKey.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['apiKey'],
        message: 'API key is required for bearer/header authentication',
      });
    }
  });
export type CrmEnrichmentConnectorUpsertInput = z.infer<typeof zCrmEnrichmentConnectorUpsertInput>;

export const zCrmEnrichmentConnectorUpsertCommand = z.strictObject({
  id: zId,
  preset: z.enum(ENRICHMENT_CONNECTOR_PRESETS),
  name: z.string().trim().min(1).max(ENRICHMENT_CONNECTOR_NAME_MAX),
  endpointUrl: zConnectorEndpointUrl,
  authMode: z.enum(ENRICHMENT_CONNECTOR_AUTH_MODES),
  authHeaderName: zConnectorAuthHeaderName.nullable().optional(),
  enabled: z.boolean().default(true),
  sealedCredential: z
    .strictObject({
      keyId: z.string().trim().min(1).max(64),
      envelope: z.string().trim().min(1).max(16_384),
      maskedKeySuffix: z.string().trim().min(1).max(12),
    })
    .optional(),
});
export type CrmEnrichmentConnectorUpsertCommand = z.infer<typeof zCrmEnrichmentConnectorUpsertCommand>;

export const zCrmEnrichmentConnectorRef = z.strictObject({
  connectorId: zId,
});
export type CrmEnrichmentConnectorRef = z.infer<typeof zCrmEnrichmentConnectorRef>;

export const zCrmEnrichmentConnectorRemoveOutput = z.strictObject({
  connectorId: zId,
  removed: z.boolean(),
});
export type CrmEnrichmentConnectorRemoveOutput = z.infer<typeof zCrmEnrichmentConnectorRemoveOutput>;

export const zCrmEnrichmentConnectorRecordTestCommand = z.strictObject({
  connectorId: zId,
  status: z.enum(ENRICHMENT_CONNECTOR_TEST_STATUSES),
  errorCode: z.string().trim().min(1).max(64).nullable(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
});
export type CrmEnrichmentConnectorRecordTestCommand = z.infer<typeof zCrmEnrichmentConnectorRecordTestCommand>;

export const zCrmEnrichmentConnectorTestOutput = z.strictObject({
  connectorId: zId,
  status: z.enum(ENRICHMENT_CONNECTOR_TEST_STATUSES),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  errorCode: z.string().max(64).nullable(),
  testedAt: z.iso.datetime({ offset: true }),
  candidateCount: z.number().int().min(0),
});
export type CrmEnrichmentConnectorTestOutput = z.infer<typeof zCrmEnrichmentConnectorTestOutput>;

export const zCrmEnrichmentConnectorLookupInput = z.strictObject({
  connectorId: zId,
  partyId: zId,
  stageProposals: z.boolean().default(true),
});
export type CrmEnrichmentConnectorLookupInput = z.infer<typeof zCrmEnrichmentConnectorLookupInput>;

export const zEnrichmentExternalCandidatePreview = z.strictObject({
  field: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS),
  value: z.string().min(1).max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX),
});
export type EnrichmentExternalCandidatePreview = z.infer<typeof zEnrichmentExternalCandidatePreview>;

export const zEnrichmentExternalProposalView = z.strictObject({
  id: zId,
  partyId: zId,
  partyKind: zPartyKind,
  partyName: z.string().max(300),
  partyVersion: z.number().int().min(1),
  connectorId: zId.nullable(),
  source: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_SOURCES),
  sourceLabel: z.string().max(ENRICHMENT_SOURCE_LABEL_MAX),
  field: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS),
  currentValue: z.string().max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX).nullable(),
  currentLabel: z.string().max(300).nullable().optional(),
  proposedValue: z.string().min(1).max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX),
  proposedLabel: z.string().max(300).nullable().optional(),
  isHumanVerified: z.boolean(),
  tainted: z.boolean(),
  actorOrigin: z.enum(['user', 'mcp']),
  status: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES),
  createdBy: zId,
  decidedBy: zId.nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type EnrichmentExternalProposalView = z.infer<typeof zEnrichmentExternalProposalView>;

export const zCrmEnrichmentConnectorLookupOutput = z.strictObject({
  connectorId: zId,
  partyId: zId,
  status: z.enum(ENRICHMENT_CONNECTOR_TEST_STATUSES),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  errorCode: z.string().max(64).nullable(),
  candidates: z.array(zEnrichmentExternalCandidatePreview),
  stagedCount: z.number().int().min(0),
  deduplicatedCount: z.number().int().min(0),
  stagedProposals: z.array(zEnrichmentExternalProposalView),
});
export type CrmEnrichmentConnectorLookupOutput = z.infer<typeof zCrmEnrichmentConnectorLookupOutput>;

export const zCrmEnrichmentExternalProposalListInput = z.strictObject({
  status: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_STATUSES).default('pending'),
  partyId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type CrmEnrichmentExternalProposalListInput = z.infer<typeof zCrmEnrichmentExternalProposalListInput>;

export const zCrmEnrichmentExternalProposalListOutput = z.strictObject({
  items: z.array(zEnrichmentExternalProposalView),
});
export type CrmEnrichmentExternalProposalListOutput = z.infer<typeof zCrmEnrichmentExternalProposalListOutput>;

export const zCrmEnrichmentExternalProposalStageItem = z.strictObject({
  field: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS),
  proposedValue: z.string().trim().min(1).max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX),
});
export type CrmEnrichmentExternalProposalStageItem = z.infer<typeof zCrmEnrichmentExternalProposalStageItem>;

export const zCrmEnrichmentExternalProposalStageInput = z.strictObject({
  partyId: zId,
  connectorId: zId.nullable().optional(),
  sourceLabel: z.string().trim().min(1).max(ENRICHMENT_SOURCE_LABEL_MAX),
  candidates: z.array(zCrmEnrichmentExternalProposalStageItem).min(1).max(ENRICHMENT_EXTERNAL_PROPOSAL_STAGE_MAX),
});
export type CrmEnrichmentExternalProposalStageInput = z.infer<typeof zCrmEnrichmentExternalProposalStageInput>;

export const zCrmEnrichmentExternalProposalStageOutput = z.strictObject({
  stagedCount: z.number().int().min(0),
  deduplicatedCount: z.number().int().min(0),
  items: z.array(zEnrichmentExternalProposalView),
});
export type CrmEnrichmentExternalProposalStageOutput = z.infer<typeof zCrmEnrichmentExternalProposalStageOutput>;

export const zCrmEnrichmentExternalProposalDecideInput = z
  .strictObject({
    proposalId: zId,
    decision: z.enum(['apply', 'dismiss']),
    expectedPartyVersion: z.number().int().min(1).optional(),
    confirmOverwriteVerified: z.boolean().optional(),
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.decision === 'apply' && val.expectedPartyVersion === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedPartyVersion'],
        message: 'expectedPartyVersion is required when decision is apply',
      });
    }
  });
export type CrmEnrichmentExternalProposalDecideInput = z.infer<typeof zCrmEnrichmentExternalProposalDecideInput>;

export const zCrmEnrichmentExternalProposalDecideCommand = z
  .strictObject({
    proposalId: zId,
    decision: z.enum(['apply', 'dismiss']),
    expectedPartyVersion: z.number().int().min(1).optional(),
    confirmOverwriteVerified: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.decision === 'apply' && val.expectedPartyVersion === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['expectedPartyVersion'],
        message: 'expectedPartyVersion is required when decision is apply',
      });
    }
  });
export type CrmEnrichmentExternalProposalDecideCommand = z.infer<typeof zCrmEnrichmentExternalProposalDecideCommand>;

export const zCrmEnrichmentExternalProposalDecideOutput = z.strictObject({
  proposalId: zId,
  status: z.enum(['applied', 'dismissed']),
  partyId: zId,
  partyVersion: z.number().int().min(1),
  appliedToParty: z.boolean(),
});
export type CrmEnrichmentExternalProposalDecideOutput = z.infer<typeof zCrmEnrichmentExternalProposalDecideOutput>;

export const zMcpEnrichmentProposeExternal = z.strictObject({
  partyId: zId,
  field: z.enum(ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS),
  proposedValue: z.string().trim().min(1).max(ENRICHMENT_EXTERNAL_PROPOSAL_VALUE_MAX),
  sourceLabel: z.string().trim().min(1).max(ENRICHMENT_SOURCE_LABEL_MAX).default('External AI Directory'),
});
export type McpEnrichmentProposeExternal = z.infer<typeof zMcpEnrichmentProposeExternal>;

// -------------------------------------------------------------------------------------------------------------
// Batch 1-click and scheduled B2B company enrichment (#9546).
// -------------------------------------------------------------------------------------------------------------

export const ENRICHMENT_BATCH_MAX_COMPANIES = 100;
export const ENRICHMENT_BATCH_LIST_LIMIT = 20;
export const ENRICHMENT_BATCH_LOGO_DATA_URI_RE =
  /^data:image\/(?:png|jpeg|webp|x-icon);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const ENRICHMENT_BATCH_CADENCES = ['off', 'weekly', 'biweekly'] as const;
export type EnrichmentBatchCadence = (typeof ENRICHMENT_BATCH_CADENCES)[number];

export const ENRICHMENT_BATCH_TRIGGERS = ['manual', 'scheduled'] as const;
export type EnrichmentBatchTrigger = (typeof ENRICHMENT_BATCH_TRIGGERS)[number];

export const ENRICHMENT_BATCH_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type EnrichmentBatchStatus = (typeof ENRICHMENT_BATCH_STATUSES)[number];

export const ENRICHMENT_BATCH_STOP_REASONS = ['rate_limit', 'unavailable', 'disabled'] as const;
export type EnrichmentBatchStopReason = (typeof ENRICHMENT_BATCH_STOP_REASONS)[number];

export const zEnrichmentBatchScheduleOutput = z.strictObject({
  cadence: z.enum(ENRICHMENT_BATCH_CADENCES),
  nextRunAt: z.iso.datetime({ offset: true }).nullable(),
  lastRunAt: z.iso.datetime({ offset: true }).nullable(),
  lastRunId: zId.nullable(),
  updatedAt: z.iso.datetime({ offset: true }).nullable(),
  canEdit: z.boolean(),
});
export type EnrichmentBatchScheduleOutput = z.infer<typeof zEnrichmentBatchScheduleOutput>;

export const zEnrichmentBatchScheduleSetInput = z.strictObject({
  cadence: z.enum(ENRICHMENT_BATCH_CADENCES),
});
export type EnrichmentBatchScheduleSetInput = z.infer<typeof zEnrichmentBatchScheduleSetInput>;

export const zEnrichmentBatchScheduleSetRpcInput = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(128),
  cadence: z.enum(ENRICHMENT_BATCH_CADENCES),
});
export type EnrichmentBatchScheduleSetRpcInput = z.infer<typeof zEnrichmentBatchScheduleSetRpcInput>;

export const zEnrichmentBatchStartInput = z.strictObject({
  limit: z.number().int().min(1).max(ENRICHMENT_BATCH_MAX_COMPANIES).default(ENRICHMENT_BATCH_MAX_COMPANIES),
  includeMst: z.boolean().default(true),
  includeWebsite: z.boolean().default(true),
  triggerKind: z.enum(ENRICHMENT_BATCH_TRIGGERS).default('manual'),
});
export type EnrichmentBatchStartInput = z.infer<typeof zEnrichmentBatchStartInput>;

export const zEnrichmentBatchStartRpcInput = z.strictObject({
  idempotencyKey: z.string().trim().min(8).max(128),
  limit: z.number().int().min(1).max(ENRICHMENT_BATCH_MAX_COMPANIES).default(ENRICHMENT_BATCH_MAX_COMPANIES),
  includeMst: z.boolean().default(true),
  includeWebsite: z.boolean().default(true),
});
export type EnrichmentBatchStartRpcInput = z.infer<typeof zEnrichmentBatchStartRpcInput>;

export const zEnrichmentBatchRunSummary = z.strictObject({
  id: zId,
  triggerKind: z.enum(ENRICHMENT_BATCH_TRIGGERS),
  status: z.enum(ENRICHMENT_BATCH_STATUSES),
  requestedLimit: z.number().int().min(1).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  includeMst: z.boolean(),
  includeWebsite: z.boolean(),
  scannedCount: z.number().int().min(0),
  mstHitCount: z.number().int().min(0),
  websiteHitCount: z.number().int().min(0),
  logoHitCount: z.number().int().min(0),
  suggestionCount: z.number().int().min(0),
  errorCount: z.number().int().min(0),
  stopReason: z.enum(ENRICHMENT_BATCH_STOP_REASONS).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type EnrichmentBatchRunSummary = z.infer<typeof zEnrichmentBatchRunSummary>;

export const zEnrichmentBatchCompanyResult = z.strictObject({
  partyId: zId,
  partyName: z.string().max(300),
  partyVersion: z.number().int().min(1),
  taxCode: z.string().max(40).nullable(),
  websiteUrl: z.string().max(512).nullable(),
  mstFound: z.boolean(),
  mstName: z.string().max(500).nullable(),
  mstAddress: z.string().max(500).nullable(),
  mstStatusText: z.string().max(200).nullable(),
  websiteStatus: z.enum(ENRICHMENT_WEBSITE_STATUSES).nullable(),
  websiteHttpStatus: z.number().int().min(100).max(599).nullable(),
  websiteTitle: z.string().max(160).nullable(),
  websiteSiteName: z.string().max(120).nullable(),
  websiteDescription: z.string().max(300).nullable(),
  websiteLogoUrl: z.string().max(512).nullable(),
  websiteLogoDataUrl: z.string().regex(ENRICHMENT_BATCH_LOGO_DATA_URI_RE).max(20_000).nullable().default(null),
  derivedFromEmailDomain: z.boolean().default(false),
  candidates: z.array(zCrmEnrichmentCandidate).max(4),
  errorCode: z.string().max(64).nullable(),
});
export type EnrichmentBatchCompanyResult = z.infer<typeof zEnrichmentBatchCompanyResult>;

export const zEnrichmentBatchRunsListInput = z.strictObject({
  limit: z.number().int().min(1).max(ENRICHMENT_BATCH_LIST_LIMIT).default(10),
});
export type EnrichmentBatchRunsListInput = z.infer<typeof zEnrichmentBatchRunsListInput>;

export const zEnrichmentBatchRunsListOutput = z.strictObject({
  schedule: zEnrichmentBatchScheduleOutput,
  runs: z.array(zEnrichmentBatchRunSummary),
  taxLookupEnabled: z.boolean(),
  canStart: z.boolean(),
});
export type EnrichmentBatchRunsListOutput = z.infer<typeof zEnrichmentBatchRunsListOutput>;

export const zEnrichmentBatchRunGetInput = z.strictObject({
  runId: zId,
});
export type EnrichmentBatchRunGetInput = z.infer<typeof zEnrichmentBatchRunGetInput>;

export const zEnrichmentBatchRunGetOutput = z.strictObject({
  run: zEnrichmentBatchRunSummary,
  items: z.array(zEnrichmentBatchCompanyResult),
  taxLookupEnabled: z.boolean(),
});
export type EnrichmentBatchRunGetOutput = z.infer<typeof zEnrichmentBatchRunGetOutput>;
