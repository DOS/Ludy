// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 1 (#12078): Visual Deliverable Proofing, Revision Versioning,
// Pinned Markup Comments, and Client Portal Proofing contracts.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_PROOF_TITLE_MAX = 200;
export const PROJECT_PROOF_DESCRIPTION_MAX = 4000;
export const PROJECT_PROOF_DECISION_NOTE_MAX = 2000;
export const PROJECT_PROOF_REVISION_FILENAME_MAX = 255;
export const PROJECT_PROOF_REVISION_NOTES_MAX = 2000;
export const PROJECT_PROOF_PIN_BODY_MAX = 2000;
export const PROJECT_PROOF_AUTHOR_NAME_MAX = 120;
export const PROJECT_PROOF_REVISION_MAX_BYTES = 25 * 1024 * 1024;
export const PROJECT_PROOF_REVISION_PAGE_COUNT_MAX = 500;
export const PROJECT_PROOF_MAX_PER_PROJECT = 200;
export const PROJECT_PROOF_REVISIONS_MAX = 50;
export const PROJECT_PROOF_PINS_MAX_PER_PROOF = 200;
export const PROJECT_PROOF_PINS_MAX_PER_REVISION = 100;
export const PROJECT_PROOF_PORTAL_LIST_MAX = 50;
export const PROJECT_PROOF_LIST_LIMIT_MAX = 200;

export const PROJECT_PROOF_KINDS = ['design', 'document', 'video_frame', 'cad', 'other'] as const;
export type ProjectProofKind = (typeof PROJECT_PROOF_KINDS)[number];
export const zProjectProofKind = z.enum(PROJECT_PROOF_KINDS);

export const PROJECT_PROOF_STATUSES = [
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'archived',
] as const;
export type ProjectProofStatus = (typeof PROJECT_PROOF_STATUSES)[number];
export const zProjectProofStatus = z.enum(PROJECT_PROOF_STATUSES);

export const PROJECT_PROOF_DECISIONS = ['approved', 'changes_requested'] as const;
export type ProjectProofDecision = (typeof PROJECT_PROOF_DECISIONS)[number];
export const zProjectProofDecision = z.enum(PROJECT_PROOF_DECISIONS);

export const PROJECT_PROOF_DECIDED_VIAS = ['internal', 'portal'] as const;
export type ProjectProofDecidedVia = (typeof PROJECT_PROOF_DECIDED_VIAS)[number];
export const zProjectProofDecidedVia = z.enum(PROJECT_PROOF_DECIDED_VIAS);

export const PROJECT_PROOF_ALLOWED_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;
export type ProjectProofAllowedMime = (typeof PROJECT_PROOF_ALLOWED_MIMES)[number];
export const zProjectProofAllowedMime = z.enum(PROJECT_PROOF_ALLOWED_MIMES);

export const PROJECT_PROOF_PIN_AUTHOR_KINDS = ['member', 'client'] as const;
export type ProjectProofPinAuthorKind = (typeof PROJECT_PROOF_PIN_AUTHOR_KINDS)[number];
export const zProjectProofPinAuthorKind = z.enum(PROJECT_PROOF_PIN_AUTHOR_KINDS);

export const PROJECT_PROOF_PIN_STATUSES = ['open', 'resolved'] as const;
export type ProjectProofPinStatus = (typeof PROJECT_PROOF_PIN_STATUSES)[number];
export const zProjectProofPinStatus = z.enum(PROJECT_PROOF_PIN_STATUSES);

const PERCENT_COORD_RE = /^(?:100(?:\.0{1,4})?|(?:\d{1,2})(?:\.\d{1,4})?)$/;

export const zProjectProofPercentCoord = z
  .string()
  .trim()
  .regex(PERCENT_COORD_RE, 'Tọa độ ghim phải nằm trong khoảng từ 0 đến 100 với tối đa 4 chữ số thập phân');

// ---------------------------------------------------------------------------
// Internal Deliverable Proof DTOs & Command / Query Schemas
// ---------------------------------------------------------------------------

export interface ProjectProofRevisionItem {
  id: string;
  projectId: string;
  proofId: string;
  revisionNo: number;
  filename: string;
  contentType: ProjectProofAllowedMime;
  sizeBytes: number;
  sha256: string;
  pageCount: number;
  notes: string | null;
  uploadedBy: string | null;
  uploadedByName: string | null;
  createdAt: string;
}

export const zProjectProofRevisionItem: z.ZodType<ProjectProofRevisionItem, ProjectProofRevisionItem> =
  z.strictObject({
    id: zId,
    projectId: zId,
    proofId: zId,
    revisionNo: z.number().int().positive(),
    filename: z.string().min(1).max(PROJECT_PROOF_REVISION_FILENAME_MAX),
    contentType: zProjectProofAllowedMime,
    sizeBytes: z.number().int().min(1).max(PROJECT_PROOF_REVISION_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    pageCount: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX),
    notes: z.string().max(PROJECT_PROOF_REVISION_NOTES_MAX).nullable(),
    uploadedBy: zId.nullable(),
    uploadedByName: z.string().nullable(),
    createdAt: z.string(),
  });

export interface ProjectProofPinItem {
  id: string;
  projectId: string;
  proofId: string;
  revisionId: string;
  pinNo: number;
  pageNo: number;
  xPct: string;
  yPct: string;
  body: string;
  authorKind: ProjectProofPinAuthorKind;
  authorName: string;
  status: ProjectProofPinStatus;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  linkedTaskId: string | null;
  tainted: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectProofPinItem: z.ZodType<ProjectProofPinItem, ProjectProofPinItem> = z.strictObject({
  id: zId,
  projectId: zId,
  proofId: zId,
  revisionId: zId,
  pinNo: z.number().int().positive(),
  pageNo: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX),
  xPct: zProjectProofPercentCoord,
  yPct: zProjectProofPercentCoord,
  body: z.string().min(1).max(PROJECT_PROOF_PIN_BODY_MAX),
  authorKind: zProjectProofPinAuthorKind,
  authorName: z.string().min(1).max(PROJECT_PROOF_AUTHOR_NAME_MAX),
  status: zProjectProofPinStatus,
  resolvedBy: zId.nullable(),
  resolvedByName: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  linkedTaskId: zId.nullable(),
  tainted: z.boolean(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectProofItem {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  title: string;
  description: string | null;
  deliverableKind: ProjectProofKind;
  status: ProjectProofStatus;
  portalVisible: boolean;
  currentRevisionNo: number;
  revisionCount: number;
  openPinCount: number;
  totalPinCount: number;
  latestRevisionId: string | null;
  latestFilename: string | null;
  latestContentType: ProjectProofAllowedMime | null;
  decision: ProjectProofDecision | null;
  decisionRevisionId: string | null;
  decisionNote: string | null;
  decidedVia: ProjectProofDecidedVia | null;
  decidedByUserId: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  tainted: boolean;
  archivedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectProofItem: z.ZodType<ProjectProofItem, ProjectProofItem> = z.strictObject({
  id: zId,
  projectId: zId,
  seqNo: z.number().int().positive(),
  code: z.string().regex(/^PRF-[0-9]{3,}$/),
  title: z.string().min(1).max(PROJECT_PROOF_TITLE_MAX),
  description: z.string().max(PROJECT_PROOF_DESCRIPTION_MAX).nullable(),
  deliverableKind: zProjectProofKind,
  status: zProjectProofStatus,
  portalVisible: z.boolean(),
  currentRevisionNo: z.number().int().nonnegative(),
  revisionCount: z.number().int().nonnegative(),
  openPinCount: z.number().int().nonnegative(),
  totalPinCount: z.number().int().nonnegative(),
  latestRevisionId: zId.nullable(),
  latestFilename: z.string().max(PROJECT_PROOF_REVISION_FILENAME_MAX).nullable(),
  latestContentType: zProjectProofAllowedMime.nullable(),
  decision: zProjectProofDecision.nullable(),
  decisionRevisionId: zId.nullable(),
  decisionNote: z.string().max(PROJECT_PROOF_DECISION_NOTE_MAX).nullable(),
  decidedVia: zProjectProofDecidedVia.nullable(),
  decidedByUserId: zId.nullable(),
  decidedByName: z.string().max(PROJECT_PROOF_AUTHOR_NAME_MAX).nullable(),
  decidedAt: z.string().nullable(),
  tainted: z.boolean(),
  archivedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectProofSummary {
  total: number;
  draft: number;
  inReview: number;
  changesRequested: number;
  approved: number;
  archived: number;
  portalVisibleCount: number;
  openPinCount: number;
}

export const zProjectProofSummary: z.ZodType<ProjectProofSummary, ProjectProofSummary> = z.strictObject({
  total: z.number().int().nonnegative(),
  draft: z.number().int().nonnegative(),
  inReview: z.number().int().nonnegative(),
  changesRequested: z.number().int().nonnegative(),
  approved: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  portalVisibleCount: z.number().int().nonnegative(),
  openPinCount: z.number().int().nonnegative(),
});

export interface ProjectProofDetail {
  proof: ProjectProofItem;
  revisions: ProjectProofRevisionItem[];
  pins: ProjectProofPinItem[];
  canManage: boolean;
}

export const zProjectProofDetail: z.ZodType<ProjectProofDetail, ProjectProofDetail> = z.strictObject({
  proof: zProjectProofItem,
  revisions: z.array(zProjectProofRevisionItem).max(PROJECT_PROOF_REVISIONS_MAX),
  pins: z.array(zProjectProofPinItem).max(PROJECT_PROOF_PINS_MAX_PER_PROOF),
  canManage: z.boolean(),
});

export const zProjectProofListInput = z.strictObject({
  projectId: zId,
  status: zProjectProofStatus.optional(),
  includeArchived: z.boolean().default(false),
  limit: z.number().int().min(1).max(PROJECT_PROOF_LIST_LIMIT_MAX).default(100),
  offset: z.number().int().min(0).max(10_000).default(0),
});
export type ProjectProofListInput = z.input<typeof zProjectProofListInput>;

export interface ProjectProofListResult {
  projectId: string;
  items: ProjectProofItem[];
  total: number;
  summary: ProjectProofSummary;
  canManage: boolean;
}

export const zProjectProofListResult: z.ZodType<ProjectProofListResult, ProjectProofListResult> =
  z.strictObject({
    projectId: zId,
    items: z.array(zProjectProofItem),
    total: z.number().int().nonnegative(),
    summary: zProjectProofSummary,
    canManage: z.boolean(),
  });

export const zProjectProofGetInput = z.strictObject({
  projectId: zId,
  proofId: zId,
});
export type ProjectProofGetInput = z.input<typeof zProjectProofGetInput>;

export interface ProjectProofMutateResult {
  proof: ProjectProofItem;
  summary: ProjectProofSummary;
}

export const zProjectProofMutateResult: z.ZodType<ProjectProofMutateResult, ProjectProofMutateResult> =
  z.strictObject({
    proof: zProjectProofItem,
    summary: zProjectProofSummary,
  });

export const zProjectProofCreateInput = z.strictObject({
  projectId: zId,
  title: z.string().trim().min(1).max(PROJECT_PROOF_TITLE_MAX).refine(noNul, 'NUL is not allowed'),
  description: z
    .string()
    .trim()
    .max(PROJECT_PROOF_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  deliverableKind: zProjectProofKind.default('design'),
  portalVisible: z.boolean().default(false),
});
export type ProjectProofCreateInput = z.input<typeof zProjectProofCreateInput>;

export const zProjectProofUpdateInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  title: z.string().trim().min(1).max(PROJECT_PROOF_TITLE_MAX).refine(noNul, 'NUL is not allowed').optional(),
  description: z
    .string()
    .trim()
    .max(PROJECT_PROOF_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  deliverableKind: zProjectProofKind.optional(),
  portalVisible: z.boolean().optional(),
  status: z.enum(['draft', 'in_review', 'changes_requested']).optional(),
});
export type ProjectProofUpdateInput = z.input<typeof zProjectProofUpdateInput>;

export const zProjectProofPinCreateInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  revisionId: zId,
  pageNo: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX).default(1),
  xPct: zProjectProofPercentCoord,
  yPct: zProjectProofPercentCoord,
  body: z.string().trim().min(1).max(PROJECT_PROOF_PIN_BODY_MAX).refine(noNul, 'NUL is not allowed'),
});
export type ProjectProofPinCreateInput = z.input<typeof zProjectProofPinCreateInput>;

export const zProjectProofPinResolveInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  pinId: zId,
  status: zProjectProofPinStatus,
});
export type ProjectProofPinResolveInput = z.input<typeof zProjectProofPinResolveInput>;

export interface ProjectProofPinMutateResult {
  pin: ProjectProofPinItem;
}

export const zProjectProofPinMutateResult: z.ZodType<ProjectProofPinMutateResult, ProjectProofPinMutateResult> =
  z.strictObject({
    pin: zProjectProofPinItem,
  });

export const zProjectProofPinLinkTaskInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  pinId: zId,
  taskId: zId.optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectProofPinLinkTaskInput = z.input<typeof zProjectProofPinLinkTaskInput>;

export interface ProjectProofPinLinkTaskResult {
  pin: ProjectProofPinItem;
  taskId: string;
  createdTask: boolean;
}

export const zProjectProofPinLinkTaskResult: z.ZodType<
  ProjectProofPinLinkTaskResult,
  ProjectProofPinLinkTaskResult
> = z.strictObject({
  pin: zProjectProofPinItem,
  taskId: zId,
  createdTask: z.boolean(),
});

export const zProjectProofDecideInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  revisionId: zId,
  decision: zProjectProofDecision,
  decisionNote: z
    .string()
    .trim()
    .max(PROJECT_PROOF_DECISION_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
});
export type ProjectProofDecideInput = z.input<typeof zProjectProofDecideInput>;

export const zProjectProofArchiveInput = z.strictObject({
  projectId: zId,
  proofId: zId,
});
export type ProjectProofArchiveInput = z.input<typeof zProjectProofArchiveInput>;

export interface ProjectProofArchiveResult {
  archived: true;
  proof: ProjectProofItem;
  summary: ProjectProofSummary;
}

export const zProjectProofArchiveResult: z.ZodType<ProjectProofArchiveResult, ProjectProofArchiveResult> =
  z.strictObject({
    archived: z.literal(true),
    proof: zProjectProofItem,
    summary: zProjectProofSummary,
  });

export interface ProjectProofRevisionUploadResult {
  revision: ProjectProofRevisionItem;
  proof: ProjectProofItem;
}

export const zProjectProofRevisionUploadResult: z.ZodType<
  ProjectProofRevisionUploadResult,
  ProjectProofRevisionUploadResult
> = z.strictObject({
  revision: zProjectProofRevisionItem,
  proof: zProjectProofItem,
});

// ---------------------------------------------------------------------------
// Client Portal Public Proof DTOs & Request / Response Schemas
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicProofPin {
  id: string;
  revisionId: string;
  pinNo: number;
  pageNo: number;
  xPct: string;
  yPct: string;
  body: string;
  authorKind: ProjectProofPinAuthorKind;
  authorName: string;
  status: ProjectProofPinStatus;
  tainted: boolean;
  resolvedAt: string | null;
  createdAt: string;
}

export const zProjectPortalPublicProofPin: z.ZodType<
  ProjectPortalPublicProofPin,
  ProjectPortalPublicProofPin
> = z.strictObject({
  id: zId,
  revisionId: zId,
  pinNo: z.number().int().positive(),
  pageNo: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX),
  xPct: zProjectProofPercentCoord,
  yPct: zProjectProofPercentCoord,
  body: z.string().min(1).max(PROJECT_PROOF_PIN_BODY_MAX),
  authorKind: zProjectProofPinAuthorKind,
  authorName: z.string().min(1).max(PROJECT_PROOF_AUTHOR_NAME_MAX),
  status: zProjectProofPinStatus,
  tainted: z.boolean(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});

export interface ProjectPortalPublicProofRevision {
  id: string;
  revisionNo: number;
  filename: string;
  contentType: ProjectProofAllowedMime;
  sizeBytes: number;
  pageCount: number;
  notes: string | null;
  createdAt: string;
  pins: ProjectPortalPublicProofPin[];
}

export const zProjectPortalPublicProofRevision: z.ZodType<
  ProjectPortalPublicProofRevision,
  ProjectPortalPublicProofRevision
> = z.strictObject({
  id: zId,
  revisionNo: z.number().int().positive(),
  filename: z.string().min(1).max(PROJECT_PROOF_REVISION_FILENAME_MAX),
  contentType: zProjectProofAllowedMime,
  sizeBytes: z.number().int().min(1).max(PROJECT_PROOF_REVISION_MAX_BYTES),
  pageCount: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX),
  notes: z.string().max(PROJECT_PROOF_REVISION_NOTES_MAX).nullable(),
  createdAt: z.string(),
  pins: z.array(zProjectPortalPublicProofPin).max(PROJECT_PROOF_PINS_MAX_PER_REVISION),
});

export interface ProjectPortalPublicProof {
  id: string;
  code: string;
  seqNo: number;
  title: string;
  description: string | null;
  deliverableKind: ProjectProofKind;
  status: ProjectProofStatus;
  currentRevisionNo: number;
  decision: ProjectProofDecision | null;
  decisionRevisionId: string | null;
  decisionNote: string | null;
  decidedVia: ProjectProofDecidedVia | null;
  decidedByName: string | null;
  decidedAt: string | null;
  tainted: boolean;
  createdAt: string;
  updatedAt: string;
  revisions: ProjectPortalPublicProofRevision[];
}

export const zProjectPortalPublicProof: z.ZodType<ProjectPortalPublicProof, ProjectPortalPublicProof> =
  z.strictObject({
    id: zId,
    code: z.string().regex(/^PRF-[0-9]{3,}$/),
    seqNo: z.number().int().positive(),
    title: z.string().min(1).max(PROJECT_PROOF_TITLE_MAX),
    description: z.string().max(PROJECT_PROOF_DESCRIPTION_MAX).nullable(),
    deliverableKind: zProjectProofKind,
    status: zProjectProofStatus,
    currentRevisionNo: z.number().int().nonnegative(),
    decision: zProjectProofDecision.nullable(),
    decisionRevisionId: zId.nullable(),
    decisionNote: z.string().max(PROJECT_PROOF_DECISION_NOTE_MAX).nullable(),
    decidedVia: zProjectProofDecidedVia.nullable(),
    decidedByName: z.string().max(PROJECT_PROOF_AUTHOR_NAME_MAX).nullable(),
    decidedAt: z.string().nullable(),
    tainted: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
    revisions: z.array(zProjectPortalPublicProofRevision).max(PROJECT_PROOF_REVISIONS_MAX),
  });

const PORTAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const zProjectPortalProofFileInput = z.strictObject({
  token: z.string().regex(PORTAL_TOKEN_RE).optional(),
  revisionId: zId,
});
export type ProjectPortalProofFileInput = z.infer<typeof zProjectPortalProofFileInput>;

export const zProjectPortalProofPinCreateInput = z.strictObject({
  token: z.string().regex(PORTAL_TOKEN_RE).optional(),
  proofId: zId,
  revisionId: zId,
  pageNo: z.number().int().min(1).max(PROJECT_PROOF_REVISION_PAGE_COUNT_MAX).default(1),
  xPct: zProjectProofPercentCoord,
  yPct: zProjectProofPercentCoord,
  body: z.string().trim().min(1).max(PROJECT_PROOF_PIN_BODY_MAX).refine(noNul, 'NUL is not allowed'),
  authorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PROOF_AUTHOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
});
export type ProjectPortalProofPinCreateInput = z.input<typeof zProjectPortalProofPinCreateInput>;

export interface ProjectPortalProofPinCreateResult {
  pin: ProjectPortalPublicProofPin;
}

export const zProjectPortalProofPinCreateResult: z.ZodType<
  ProjectPortalProofPinCreateResult,
  ProjectPortalProofPinCreateResult
> = z.strictObject({
  pin: zProjectPortalPublicProofPin,
});

export const zProjectPortalProofDecideInput = z.strictObject({
  token: z.string().regex(PORTAL_TOKEN_RE).optional(),
  proofId: zId,
  revisionId: zId,
  decision: zProjectProofDecision,
  decidedByName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PROOF_AUTHOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  decisionNote: z
    .string()
    .trim()
    .max(PROJECT_PROOF_DECISION_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
});
export type ProjectPortalProofDecideInput = z.input<typeof zProjectPortalProofDecideInput>;

export interface ProjectPortalProofDecideResult {
  proof: {
    id: string;
    code: string;
    status: ProjectProofStatus;
    decision: ProjectProofDecision;
    decisionRevisionId: string;
    decisionNote: string | null;
    decidedVia: 'portal';
    decidedByName: string;
    decidedAt: string;
    tainted: boolean;
    updatedAt: string;
  };
}

export const zProjectPortalProofDecideResult: z.ZodType<
  ProjectPortalProofDecideResult,
  ProjectPortalProofDecideResult
> = z.strictObject({
  proof: z.strictObject({
    id: zId,
    code: z.string().regex(/^PRF-[0-9]{3,}$/),
    status: zProjectProofStatus,
    decision: zProjectProofDecision,
    decisionRevisionId: zId,
    decisionNote: z.string().max(PROJECT_PROOF_DECISION_NOTE_MAX).nullable(),
    decidedVia: z.literal('portal'),
    decidedByName: z.string().min(1).max(PROJECT_PROOF_AUTHOR_NAME_MAX),
    decidedAt: z.string(),
    tainted: z.boolean(),
    updatedAt: z.string(),
  }),
});
