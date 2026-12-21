// SPDX-License-Identifier: AGPL-3.0-only
// Partner pitch deck & company profile analyzer 3-column verifiable dossier contract (#9552 Slice 2b):
// - Column 1 (deckClaims): self-reported verbatim quotes with slide/page citations and code-extracted identifiers.
// - Column 2 (publicVerified): Vietnam MST registry lookup, SSRF-safe website probe, and MCP-attached cited research.
// - Column 3 (unverifiedAndQuestions): explicit unlisted-SME gaps and suggested meeting questions (never fabricates revenue/shareholders).
import { z } from 'zod';
import { ENRICHMENT_WEBSITE_STATUSES } from './crm-enrichment.ts';
import { zId } from './schemas.ts';

const zDossierDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const CRM_DOSSIER_REQUESTED_EVENT = 'crm.dossier_requested' as const;
export const CRM_DOSSIER_REQUESTED_WAKE_TYPE = 'engage.dossier_requested' as const;

export const CRM_DOSSIER_PDF_MIME = 'application/pdf' as const;
export const CRM_DOSSIER_DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' as const;
export const CRM_DOSSIER_PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation' as const;

export const CRM_DOSSIER_ALLOWED_MIMES = [
  CRM_DOSSIER_PDF_MIME,
  CRM_DOSSIER_DOCX_MIME,
  CRM_DOSSIER_PPTX_MIME,
] as const;
export type CrmDossierAllowedMime = (typeof CRM_DOSSIER_ALLOWED_MIMES)[number];

export const CRM_DOSSIER_MAX_PDF_BYTES = 25 * 1024 * 1024;
export const CRM_DOSSIER_MAX_PPTX_BYTES = 25 * 1024 * 1024;
export const CRM_DOSSIER_MAX_DOCX_BYTES = 10 * 1024 * 1024;
// Inline base64 RPC upload limit (~700 KiB raw -> ~933 KiB base64, safely inside /api/rpc/* 1 MiB JSON bodyLimit).
// Larger files up to 25 MiB PDF/PPTX or 10 MiB DOCX use multipart POST /api/crm/company-dossier/upload.
export const CRM_DOSSIER_RPC_MAX_BYTES = 700 * 1024;
export const CRM_DOSSIER_RPC_MAX_BASE64_CHARS = Math.ceil(CRM_DOSSIER_RPC_MAX_BYTES / 3) * 4 + 64;

export const CRM_DOSSIER_STATUSES = ['processing', 'ready', 'failed'] as const;
export type CrmDossierStatus = (typeof CRM_DOSSIER_STATUSES)[number];

export const CRM_DOSSIER_TOPICS = [
  'company',
  'product',
  'customers',
  'traction',
  'revenue',
  'funding',
  'shareholders',
  'team',
  'market',
  'other',
] as const;
export type CrmDossierTopic = (typeof CRM_DOSSIER_TOPICS)[number];

export const CRM_DOSSIER_GAP_CODES = [
  'revenue_unverified',
  'funding_unverified',
  'shareholders_unverified',
  'traction_unverified',
  'tax_code_missing',
  'website_missing',
  'mst_unverified',
  'website_unreachable',
] as const;
export type CrmDossierGapCode = (typeof CRM_DOSSIER_GAP_CODES)[number];

export const CRM_DOSSIER_RESEARCH_CATEGORIES = [
  'press',
  'financials',
  'funding',
  'corporate_structure',
  'legal',
  'other',
] as const;

export const CRM_DOSSIER_MST_STATUSES = [
  'verified',
  'not_found',
  'disabled',
  'household_skipped',
  'error',
] as const;

export const CRM_DOSSIER_CLAIMS_MAX = 24;
export const CRM_DOSSIER_QUESTIONS_MAX = 10;
export const CRM_DOSSIER_IDENTIFIERS_MAX = 5;
export const CRM_DOSSIER_MCP_RESEARCH_MAX = 50;
export const CRM_DOSSIER_MCP_RESEARCH_BATCH_MAX = 10;
export const CRM_DOSSIER_LIST_MAX = 20;

export const zCrmDossierClaim = z.strictObject({
  page: z.number().int().min(1).max(10_000),
  topic: z.enum(CRM_DOSSIER_TOPICS),
  quote: z.string().trim().min(1).max(320),
  basis: z.literal('self_reported'),
  needsVerification: z.boolean(),
});
export type CrmDossierClaim = z.infer<typeof zCrmDossierClaim>;

export const zCrmDossierTaxCodeRef = z.strictObject({
  value: z.string().regex(/^\d{10}(-\d{3})?$/),
  kind: z.enum(['enterprise', 'branch']),
  page: z.number().int().min(1).max(10_000),
});
export type CrmDossierTaxCodeRef = z.infer<typeof zCrmDossierTaxCodeRef>;

export const zCrmDossierWebsiteRef = z.strictObject({
  url: z.string().url().max(256),
  host: z.string().min(1).max(253),
  page: z.number().int().min(1).max(10_000),
});
export type CrmDossierWebsiteRef = z.infer<typeof zCrmDossierWebsiteRef>;

export const zCrmDossierDeckClaims = z.strictObject({
  source: z.enum(['deterministic', 'model']),
  pagesRead: z.number().int().min(0).max(10_000),
  totalPages: z.number().int().min(0).max(10_000),
  truncated: z.boolean(),
  detectedCompanyName: z.string().trim().min(1).max(200).nullable(),
  claims: z.array(zCrmDossierClaim).max(CRM_DOSSIER_CLAIMS_MAX),
  identifiers: z.strictObject({
    taxCodes: z.array(zCrmDossierTaxCodeRef).max(CRM_DOSSIER_IDENTIFIERS_MAX),
    websites: z.array(zCrmDossierWebsiteRef).max(CRM_DOSSIER_IDENTIFIERS_MAX),
  }),
});
export type CrmDossierDeckClaims = z.infer<typeof zCrmDossierDeckClaims>;

export const zCrmDossierMstFact = z.strictObject({
  status: z.enum(CRM_DOSSIER_MST_STATUSES),
  taxCode: z.string().regex(/^\d{10}(-\d{3})?$/),
  legalName: z.string().max(500).nullable(),
  address: z.string().max(1000).nullable(),
  operatingStatus: z.string().max(200).nullable(),
  riskLevel: z.enum(['ok', 'warning', 'unknown']),
  source: z.string().max(60).nullable(),
  checkedAt: z.iso.datetime({ offset: true }),
});
export type CrmDossierMstFact = z.infer<typeof zCrmDossierMstFact>;

export const zCrmDossierWebsiteFact = z.strictObject({
  status: z.enum(ENRICHMENT_WEBSITE_STATUSES),
  normalizedUrl: z.string().max(512),
  domain: z.string().max(253),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  title: z.string().max(160).nullable(),
  siteName: z.string().max(120).nullable(),
  description: z.string().max(300).nullable(),
  logoUrl: z.string().max(512).nullable(),
  probedAt: z.iso.datetime({ offset: true }),
});
export type CrmDossierWebsiteFact = z.infer<typeof zCrmDossierWebsiteFact>;

const zSafeHttpsSourceUrl = z
  .string()
  .trim()
  .min(12)
  .max(512)
  .refine((value) => {
    if (!/^https:\/\//i.test(value) || /[\s\p{Cc}]/u.test(value)) return false;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname.includes('.');
    } catch {
      return false;
    }
  }, 'sourceUrl must be a valid public HTTPS URL');

export const zCrmDossierMcpResearchEntry = z.strictObject({
  id: zId,
  category: z.enum(CRM_DOSSIER_RESEARCH_CATEGORIES),
  title: z.string().trim().min(1).max(300),
  summary: z.string().trim().min(1).max(1000),
  sourceUrl: zSafeHttpsSourceUrl,
  sourceName: z.string().trim().min(1).max(120),
  publishedOn: zDossierDate.nullable(),
  attachedAt: z.iso.datetime({ offset: true }),
  actorOrigin: z.literal('mcp'),
  grantId: zId,
  tainted: z.literal(true),
});
export type CrmDossierMcpResearchEntry = z.infer<typeof zCrmDossierMcpResearchEntry>;

export const zCrmDossierPublicVerified = z.strictObject({
  mst: zCrmDossierMstFact.nullable(),
  website: zCrmDossierWebsiteFact.nullable(),
  mcpResearch: z.array(zCrmDossierMcpResearchEntry).max(CRM_DOSSIER_MCP_RESEARCH_MAX),
});
export type CrmDossierPublicVerified = z.infer<typeof zCrmDossierPublicVerified>;

export const zCrmDossierGap = z.strictObject({
  code: z.enum(CRM_DOSSIER_GAP_CODES),
  topic: z.union([z.enum(CRM_DOSSIER_TOPICS), z.literal('identity')]),
  reason: z.string().trim().min(1).max(300),
});
export type CrmDossierGap = z.infer<typeof zCrmDossierGap>;

export const zCrmDossierQuestion = z.strictObject({
  topic: z.enum(CRM_DOSSIER_TOPICS),
  text: z.string().trim().min(6).max(240),
});
export type CrmDossierQuestion = z.infer<typeof zCrmDossierQuestion>;

export const zCrmDossierUnverifiedAndQuestions = z.strictObject({
  gaps: z.array(zCrmDossierGap).max(20),
  questions: z.array(zCrmDossierQuestion).max(CRM_DOSSIER_QUESTIONS_MAX),
  smeDisclosure: z.string().trim().min(1).max(500),
});
export type CrmDossierUnverifiedAndQuestions = z.infer<typeof zCrmDossierUnverifiedAndQuestions>;

export const zCrmCompanyDossier = z.strictObject({
  id: zId,
  partyId: zId.nullable(),
  dealId: zId.nullable(),
  sourceFileId: zId.nullable(),
  sourceFilename: z.string().min(1).max(300),
  status: z.enum(CRM_DOSSIER_STATUSES),
  deckClaims: zCrmDossierDeckClaims,
  publicVerified: zCrmDossierPublicVerified,
  unverifiedAndQuestions: zCrmDossierUnverifiedAndQuestions,
  createdByUserId: zId,
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type CrmCompanyDossier = z.infer<typeof zCrmCompanyDossier>;

export const zCrmDossierAnalyzeInput = z
  .strictObject({
    partyId: zId.optional(),
    dealId: zId.optional(),
    filename: z.string().trim().min(1).max(300),
    mimeType: z.enum(CRM_DOSSIER_ALLOWED_MIMES),
    fileBase64: z.string().min(1).max(CRM_DOSSIER_RPC_MAX_BASE64_CHARS),
    locale: z.enum(['vi', 'en']).default('vi'),
    requestExternalResearch: z.boolean().default(false),
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
  })
  .refine((v) => v.partyId !== undefined || v.dealId !== undefined, {
    message: 'Cần chọn công ty hoặc cơ hội cho hồ sơ đối tác',
    path: ['partyId'],
  });
export type CrmDossierAnalyzeInput = z.infer<typeof zCrmDossierAnalyzeInput>;

export const zCrmDossierListInput = z
  .strictObject({
    partyId: zId.optional(),
    dealId: zId.optional(),
    limit: z.number().int().min(1).max(CRM_DOSSIER_LIST_MAX).default(10),
  })
  .refine((v) => v.partyId !== undefined || v.dealId !== undefined, {
    message: 'Cần truyền partyId hoặc dealId',
    path: ['partyId'],
  });

export const zCrmDossierListOutput = z.strictObject({
  items: z.array(zCrmCompanyDossier),
});
export type CrmDossierListOutput = z.infer<typeof zCrmDossierListOutput>;

export const zCrmDossierGetInput = z.strictObject({
  dossierId: zId,
});

export const zCrmDossierRequestResearchInput = z.strictObject({
  dossierId: zId,
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

export const zCrmDossierRequestResearchOutput = z.strictObject({
  dossierId: zId,
  requested: z.literal(true),
  requestedOn: zDossierDate,
});
export type CrmDossierRequestResearchOutput = z.infer<typeof zCrmDossierRequestResearchOutput>;

export const CRM_DOSSIER_APPLY_FIELDS = ['tax_code', 'website', 'address'] as const;
export type CrmDossierApplyField = (typeof CRM_DOSSIER_APPLY_FIELDS)[number];

export const zCrmDossierApplyToCompanyInput = z.strictObject({
  dossierId: zId,
  partyId: zId,
  fields: z.array(z.enum(CRM_DOSSIER_APPLY_FIELDS)).min(1).max(3),
  confirmOverwriteVerified: z.boolean().default(false),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

export const zCrmDossierApplyToCompanyOutput = z.strictObject({
  dossierId: zId,
  partyId: zId,
  appliedFields: z.array(z.enum(CRM_DOSSIER_APPLY_FIELDS)),
  skippedVerifiedFields: z.array(z.enum(CRM_DOSSIER_APPLY_FIELDS)),
  partyVersion: z.number().int().min(1),
});
export type CrmDossierApplyToCompanyOutput = z.infer<typeof zCrmDossierApplyToCompanyOutput>;

export const zCrmDossierAttachResearchItemInput = z.strictObject({
  category: z.enum(CRM_DOSSIER_RESEARCH_CATEGORIES),
  title: z.string().trim().min(1).max(300),
  summary: z.string().trim().min(1).max(1000),
  sourceUrl: zSafeHttpsSourceUrl,
  sourceName: z.string().trim().min(1).max(120),
  publishedOn: zDossierDate.nullable().optional(),
});

export const zCrmDossierAttachResearchInput = z.strictObject({
  dossierId: zId,
  findings: z.array(zCrmDossierAttachResearchItemInput).min(1).max(CRM_DOSSIER_MCP_RESEARCH_BATCH_MAX),
});

export const zCrmDossierAttachResearchOutput = z.strictObject({
  dossierId: zId,
  attachedCount: z.number().int().min(1).max(CRM_DOSSIER_MCP_RESEARCH_BATCH_MAX),
  totalResearchCount: z.number().int().min(1).max(CRM_DOSSIER_MCP_RESEARCH_MAX),
  tainted: z.literal(true),
  actorOrigin: z.literal('mcp'),
});
export type CrmDossierAttachResearchOutput = z.infer<typeof zCrmDossierAttachResearchOutput>;

export const zCrmMcpDossierGetInput = z.strictObject({
  dossierId: zId,
});

export const zCrmMcpDossierGetOutput = z.strictObject({
  dossierId: zId,
  partyId: zId.nullable(),
  dealId: zId.nullable(),
  status: z.enum(CRM_DOSSIER_STATUSES),
  detectedCompanyName: z.string().max(200).nullable(),
  taxCodes: z.array(z.string().regex(/^\d{10}(-\d{3})?$/)).max(CRM_DOSSIER_IDENTIFIERS_MAX),
  websites: z.array(z.string().max(256)).max(CRM_DOSSIER_IDENTIFIERS_MAX),
  verifiedLegalName: z.string().max(500).nullable(),
  verifiedDomain: z.string().max(253).nullable(),
  unverifiedGapCodes: z.array(z.enum(CRM_DOSSIER_GAP_CODES)).max(20),
  attachedResearchCount: z.number().int().min(0).max(CRM_DOSSIER_MCP_RESEARCH_MAX),
  tainted: z.literal(true),
});
export type CrmMcpDossierGetOutput = z.infer<typeof zCrmMcpDossierGetOutput>;

export const zCrmDossierRequestedEventPayload = z.strictObject({
  dossierId: zId,
  requestedOn: zDossierDate,
});
