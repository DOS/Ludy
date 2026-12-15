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
  'conversation_message',
  'booking',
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
});
export type CrmEnrichmentPreviewOutput = z.infer<typeof zCrmEnrichmentPreviewOutput>;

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
