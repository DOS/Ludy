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
  suppressionScope: z.enum(['all', 'marketing']).nullable(),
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
