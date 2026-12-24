// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 1 (#12328): Daily Site Logs & Field Progress Reports,
// Before/After Photo Attachments, and Client Portal Progress Feed contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_SITE_LOG_TITLE_MAX = 200;
export const PROJECT_SITE_LOG_SUMMARY_MAX = 4000;
export const PROJECT_SITE_LOG_WORK_COMPLETED_MAX = 8000;
export const PROJECT_SITE_LOG_BLOCKERS_MAX = 4000;
export const PROJECT_SITE_LOG_SAFETY_NOTES_MAX = 4000;
export const PROJECT_SITE_LOG_CREW_COUNT_MAX = 10_000;
export const PROJECT_SITE_LOG_LIST_LIMIT_MAX = 100;
export const PROJECT_SITE_LOG_PORTAL_LIST_MAX = 30;
export const PROJECT_SITE_LOG_PHOTO_CAPTION_MAX = 500;
export const PROJECT_SITE_LOG_PHOTO_FILENAME_MAX = 255;
export const PROJECT_SITE_LOG_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG = 20;

export const PROJECT_SITE_LOG_WEATHERS = ['sunny', 'cloudy', 'rainy', 'stormy', 'other'] as const;
export type ProjectSiteLogWeather = (typeof PROJECT_SITE_LOG_WEATHERS)[number];
export const zProjectSiteLogWeather = z.enum(PROJECT_SITE_LOG_WEATHERS);

export const PROJECT_SITE_LOG_STATUSES = ['draft', 'published'] as const;
export type ProjectSiteLogStatus = (typeof PROJECT_SITE_LOG_STATUSES)[number];
export const zProjectSiteLogStatus = z.enum(PROJECT_SITE_LOG_STATUSES);

export const PROJECT_SITE_LOG_PHOTO_KINDS = ['before', 'after', 'progress', 'issue'] as const;
export type ProjectSiteLogPhotoKind = (typeof PROJECT_SITE_LOG_PHOTO_KINDS)[number];
export const zProjectSiteLogPhotoKind = z.enum(PROJECT_SITE_LOG_PHOTO_KINDS);

export const PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ProjectSiteLogPhotoAllowedMime = (typeof PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES)[number];
export const zProjectSiteLogPhotoAllowedMime = z.enum(PROJECT_SITE_LOG_PHOTO_ALLOWED_MIMES);

// ---------------------------------------------------------------------------
// Internal Daily Site Log DTOs & Command / Query Schemas
// ---------------------------------------------------------------------------

export interface ProjectSiteLogPhotoItem {
  id: string;
  projectId: string;
  siteLogId: string;
  photoKind: ProjectSiteLogPhotoKind;
  caption: string;
  sortOrder: number;
  filename: string;
  contentType: ProjectSiteLogPhotoAllowedMime;
  sizeBytes: number;
  sha256: string;
  portalVisible: boolean;
  uploadedBy: string;
  uploadedByName: string | null;
  createdAt: string;
}

export const zProjectSiteLogPhotoItem: z.ZodType<ProjectSiteLogPhotoItem, ProjectSiteLogPhotoItem> =
  z.strictObject({
    id: zId,
    projectId: zId,
    siteLogId: zId,
    photoKind: zProjectSiteLogPhotoKind,
    caption: z.string().max(PROJECT_SITE_LOG_PHOTO_CAPTION_MAX),
    sortOrder: z.number().int().nonnegative(),
    filename: z.string().min(1).max(PROJECT_SITE_LOG_PHOTO_FILENAME_MAX),
    contentType: zProjectSiteLogPhotoAllowedMime,
    sizeBytes: z.number().int().min(1).max(PROJECT_SITE_LOG_PHOTO_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    portalVisible: z.boolean(),
    uploadedBy: zId,
    uploadedByName: z.string().nullable(),
    createdAt: z.string(),
  });

export interface ProjectSiteLogItem {
  id: string;
  projectId: string;
  logDate: string;
  title: string;
  summary: string;
  weather: ProjectSiteLogWeather;
  crewCount: number;
  workCompleted: string;
  blockers: string;
  safetyNotes: string;
  status: ProjectSiteLogStatus;
  portalVisible: boolean;
  publishedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  photos: ProjectSiteLogPhotoItem[];
}

export const zProjectSiteLogItem: z.ZodType<ProjectSiteLogItem, ProjectSiteLogItem> = z.strictObject({
  id: zId,
  projectId: zId,
  logDate: zLocalDate,
  title: z.string().min(1).max(PROJECT_SITE_LOG_TITLE_MAX),
  summary: z.string().max(PROJECT_SITE_LOG_SUMMARY_MAX),
  weather: zProjectSiteLogWeather,
  crewCount: z.number().int().min(0).max(PROJECT_SITE_LOG_CREW_COUNT_MAX),
  workCompleted: z.string().max(PROJECT_SITE_LOG_WORK_COMPLETED_MAX),
  blockers: z.string().max(PROJECT_SITE_LOG_BLOCKERS_MAX),
  safetyNotes: z.string().max(PROJECT_SITE_LOG_SAFETY_NOTES_MAX),
  status: zProjectSiteLogStatus,
  portalVisible: z.boolean(),
  publishedAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  photos: z.array(zProjectSiteLogPhotoItem).max(PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG),
});

export interface ProjectSiteLogSummary {
  totalLogs: number;
  publishedCount: number;
  portalVisibleCount: number;
  photoCount: number;
  beforeCount: number;
  afterCount: number;
}

export const zProjectSiteLogSummary: z.ZodType<ProjectSiteLogSummary, ProjectSiteLogSummary> =
  z.strictObject({
    totalLogs: z.number().int().nonnegative(),
    publishedCount: z.number().int().nonnegative(),
    portalVisibleCount: z.number().int().nonnegative(),
    photoCount: z.number().int().nonnegative(),
    beforeCount: z.number().int().nonnegative(),
    afterCount: z.number().int().nonnegative(),
  });

export const zProjectSiteLogListInput = z.strictObject({
  projectId: zId,
  status: zProjectSiteLogStatus.optional(),
  portalVisible: z.boolean().optional(),
  fromDate: zLocalDate.optional(),
  toDate: zLocalDate.optional(),
  limit: z.number().int().min(1).max(PROJECT_SITE_LOG_LIST_LIMIT_MAX).default(50),
});
export type ProjectSiteLogListInput = z.input<typeof zProjectSiteLogListInput>;

export interface ProjectSiteLogListResult {
  projectId: string;
  items: ProjectSiteLogItem[];
  summary: ProjectSiteLogSummary;
  canManage: boolean;
}

export const zProjectSiteLogListResult: z.ZodType<ProjectSiteLogListResult, ProjectSiteLogListResult> =
  z.strictObject({
    projectId: zId,
    items: z.array(zProjectSiteLogItem).max(PROJECT_SITE_LOG_LIST_LIMIT_MAX),
    summary: zProjectSiteLogSummary,
    canManage: z.boolean(),
  });

export const zProjectSiteLogGetInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
});
export type ProjectSiteLogGetInput = z.input<typeof zProjectSiteLogGetInput>;

export interface ProjectSiteLogDetail {
  siteLog: ProjectSiteLogItem;
  canEdit: boolean;
  canManage: boolean;
}

export const zProjectSiteLogDetail: z.ZodType<ProjectSiteLogDetail, ProjectSiteLogDetail> = z.strictObject({
  siteLog: zProjectSiteLogItem,
  canEdit: z.boolean(),
  canManage: z.boolean(),
});

export const zProjectSiteLogCreateInput = z.strictObject({
  projectId: zId,
  logDate: zLocalDate,
  title: z.string().trim().min(1).max(PROJECT_SITE_LOG_TITLE_MAX).refine(noNul, 'NUL is not allowed'),
  summary: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  weather: zProjectSiteLogWeather.default('sunny'),
  crewCount: z.number().int().min(0).max(PROJECT_SITE_LOG_CREW_COUNT_MAX).default(0),
  workCompleted: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_WORK_COMPLETED_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  blockers: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_BLOCKERS_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  safetyNotes: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_SAFETY_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  status: zProjectSiteLogStatus.default('draft'),
  portalVisible: z.boolean().default(false),
});
export type ProjectSiteLogCreateInput = z.input<typeof zProjectSiteLogCreateInput>;

export const zProjectSiteLogUpdateInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
  logDate: zLocalDate.optional(),
  title: z.string().trim().min(1).max(PROJECT_SITE_LOG_TITLE_MAX).refine(noNul, 'NUL is not allowed').optional(),
  summary: z.string().trim().max(PROJECT_SITE_LOG_SUMMARY_MAX).refine(noNul, 'NUL is not allowed').optional(),
  weather: zProjectSiteLogWeather.optional(),
  crewCount: z.number().int().min(0).max(PROJECT_SITE_LOG_CREW_COUNT_MAX).optional(),
  workCompleted: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_WORK_COMPLETED_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  blockers: z.string().trim().max(PROJECT_SITE_LOG_BLOCKERS_MAX).refine(noNul, 'NUL is not allowed').optional(),
  safetyNotes: z
    .string()
    .trim()
    .max(PROJECT_SITE_LOG_SAFETY_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  portalVisible: z.boolean().optional(),
});
export type ProjectSiteLogUpdateInput = z.input<typeof zProjectSiteLogUpdateInput>;

export const zProjectSiteLogPublishInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
  status: zProjectSiteLogStatus,
  portalVisible: z.boolean().optional(),
  expectedUpdatedAt: z.string().min(1).max(64).refine(noNul, 'NUL is not allowed').optional(),
});
export type ProjectSiteLogPublishInput = z.input<typeof zProjectSiteLogPublishInput>;

export const zProjectSiteLogDeleteInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
});
export type ProjectSiteLogDeleteInput = z.input<typeof zProjectSiteLogDeleteInput>;

export interface ProjectSiteLogMutateResult {
  siteLog: ProjectSiteLogItem;
  summary: ProjectSiteLogSummary;
}

export const zProjectSiteLogMutateResult: z.ZodType<ProjectSiteLogMutateResult, ProjectSiteLogMutateResult> =
  z.strictObject({
    siteLog: zProjectSiteLogItem,
    summary: zProjectSiteLogSummary,
  });

export interface ProjectSiteLogDeleteResult {
  projectId: string;
  siteLogId: string;
  deleted: boolean;
  storageKeys: string[];
  summary: ProjectSiteLogSummary;
}

export const zProjectSiteLogDeleteResult: z.ZodType<ProjectSiteLogDeleteResult, ProjectSiteLogDeleteResult> =
  z.strictObject({
    projectId: zId,
    siteLogId: zId,
    deleted: z.boolean(),
    storageKeys: z.array(z.string()),
    summary: zProjectSiteLogSummary,
  });

export const zProjectSiteLogPhotoUpdateInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
  photoId: zId,
  photoKind: zProjectSiteLogPhotoKind.optional(),
  caption: z.string().trim().max(PROJECT_SITE_LOG_PHOTO_CAPTION_MAX).refine(noNul, 'NUL is not allowed').optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  portalVisible: z.boolean().optional(),
});
export type ProjectSiteLogPhotoUpdateInput = z.input<typeof zProjectSiteLogPhotoUpdateInput>;

export const zProjectSiteLogPhotoDeleteInput = z.strictObject({
  projectId: zId,
  siteLogId: zId,
  photoId: zId,
});
export type ProjectSiteLogPhotoDeleteInput = z.input<typeof zProjectSiteLogPhotoDeleteInput>;

export interface ProjectSiteLogPhotoMutateResult {
  photo: ProjectSiteLogPhotoItem;
}

export const zProjectSiteLogPhotoMutateResult: z.ZodType<
  ProjectSiteLogPhotoMutateResult,
  ProjectSiteLogPhotoMutateResult
> = z.strictObject({
  photo: zProjectSiteLogPhotoItem,
});

export interface ProjectSiteLogPhotoDeleteResult {
  projectId: string;
  siteLogId: string;
  photoId: string;
  deleted: boolean;
  storageKey: string;
}

export const zProjectSiteLogPhotoDeleteResult: z.ZodType<
  ProjectSiteLogPhotoDeleteResult,
  ProjectSiteLogPhotoDeleteResult
> = z.strictObject({
  projectId: zId,
  siteLogId: zId,
  photoId: zId,
  deleted: z.boolean(),
  storageKey: z.string(),
});

export interface ProjectSiteLogPhotoUploadResult {
  photo: ProjectSiteLogPhotoItem;
}

export const zProjectSiteLogPhotoUploadResult: z.ZodType<
  ProjectSiteLogPhotoUploadResult,
  ProjectSiteLogPhotoUploadResult
> = z.strictObject({
  photo: zProjectSiteLogPhotoItem,
});

// ---------------------------------------------------------------------------
// Public Client Portal Site Log DTOs & Input Schemas
// Strictly excludes blockers, safetyNotes, storageKey, sha256, and staff IDs.
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicSiteLogPhoto {
  id: string;
  photoKind: ProjectSiteLogPhotoKind;
  caption: string;
  sortOrder: number;
  filename: string;
  contentType: ProjectSiteLogPhotoAllowedMime;
  sizeBytes: number;
  createdAt: string;
}

export const zProjectPortalPublicSiteLogPhoto: z.ZodType<
  ProjectPortalPublicSiteLogPhoto,
  ProjectPortalPublicSiteLogPhoto
> = z.strictObject({
  id: zId,
  photoKind: zProjectSiteLogPhotoKind,
  caption: z.string().max(PROJECT_SITE_LOG_PHOTO_CAPTION_MAX),
  sortOrder: z.number().int().nonnegative(),
  filename: z.string().min(1).max(PROJECT_SITE_LOG_PHOTO_FILENAME_MAX),
  contentType: zProjectSiteLogPhotoAllowedMime,
  sizeBytes: z.number().int().min(1).max(PROJECT_SITE_LOG_PHOTO_MAX_BYTES),
  createdAt: z.string(),
});

export interface ProjectPortalPublicSiteLog {
  id: string;
  logDate: string;
  title: string;
  summary: string;
  weather: ProjectSiteLogWeather;
  crewCount: number;
  workCompleted: string;
  publishedAt: string | null;
  photos: ProjectPortalPublicSiteLogPhoto[];
}

export const zProjectPortalPublicSiteLog: z.ZodType<ProjectPortalPublicSiteLog, ProjectPortalPublicSiteLog> =
  z.strictObject({
    id: zId,
    logDate: zLocalDate,
    title: z.string().min(1).max(PROJECT_SITE_LOG_TITLE_MAX),
    summary: z.string().max(PROJECT_SITE_LOG_SUMMARY_MAX),
    weather: zProjectSiteLogWeather,
    crewCount: z.number().int().min(0).max(PROJECT_SITE_LOG_CREW_COUNT_MAX),
    workCompleted: z.string().max(PROJECT_SITE_LOG_WORK_COMPLETED_MAX),
    publishedAt: z.string().nullable(),
    photos: z.array(zProjectPortalPublicSiteLogPhoto).max(PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG),
  });

const PORTAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const zProjectPortalSiteLogPhotoInput = z.strictObject({
  token: z.string().regex(PORTAL_TOKEN_RE).optional(),
  photoId: zId,
});
export type ProjectPortalSiteLogPhotoInput = z.infer<typeof zProjectPortalSiteLogPhotoInput>;
