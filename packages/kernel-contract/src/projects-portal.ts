// SPDX-License-Identifier: AGPL-3.0-only
// Projects Client Portals Slice 1 contract (Refs #5893, parent #2603, ADR-0062).
// Read-only 256-bit capability links (43-char base64url, stored only as SHA-256 token_hash)
// and strict per-task allowlists with optional clientTitle / clientSummary overrides.
import { z } from 'zod';
import { zId, zTaskStatus } from './schemas.ts';

export const PROJECT_PORTAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PROJECT_PORTAL_PAGE_PREFIX = '/-/portal';
export const PROJECT_PORTAL_LABEL_MAX = 120;
export const PROJECT_PORTAL_TASK_TITLE_MAX = 200;
export const PROJECT_PORTAL_TASK_SUMMARY_MAX = 2000;
export const PROJECT_PORTAL_EMAILS_MAX = 10;
export const PROJECT_PORTAL_LINKS_MAX = 50;
export const PROJECT_PORTAL_TASKS_MAX = 200;
export const PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT = 30;
export const PROJECT_PORTAL_EXPIRY_DAYS_MIN = 1;
export const PROJECT_PORTAL_EXPIRY_DAYS_MAX = 365;

const noNul = (s: string) => !s.includes('\u0000');

export const zProjectPortalLabel = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_LABEL_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalEmail = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalAllowedEmails = z.array(zProjectPortalEmail).max(PROJECT_PORTAL_EMAILS_MAX);

export const zProjectPortalTaskClientTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_TASK_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalTaskClientSummary = z
  .string()
  .trim()
  .max(PROJECT_PORTAL_TASK_SUMMARY_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalExpiryDays = z
  .number()
  .int()
  .min(PROJECT_PORTAL_EXPIRY_DAYS_MIN)
  .max(PROJECT_PORTAL_EXPIRY_DAYS_MAX);

export const zProjectPortalBrand = z.strictObject({
  name: z.string().nullable(),
  logo: z.string().nullable(),
  accent: z.string().nullable(),
  hideCrove: z.boolean(),
});
export type ProjectPortalBrand = z.infer<typeof zProjectPortalBrand>;

export const zProjectPortalPublicTask = z.strictObject({
  id: zId,
  title: z.string().max(300),
  summary: z.string().max(PROJECT_PORTAL_TASK_SUMMARY_MAX).nullable(),
  status: zTaskStatus,
  due: z.string().nullable(),
});
export type ProjectPortalPublicTask = z.infer<typeof zProjectPortalPublicTask>;

export const zProjectPortalPublicViewOtpRequired = z.strictObject({
  requiresEmailOtp: z.literal(true),
  org: z.string().max(200),
  brand: zProjectPortalBrand.nullable(),
  expiresAt: z.string(),
});

export const zProjectPortalPublicViewOpen = z.strictObject({
  requiresEmailOtp: z.literal(false),
  org: z.string().max(200),
  brand: zProjectPortalBrand.nullable(),
  portalLabel: z.string().max(PROJECT_PORTAL_LABEL_MAX),
  expiresAt: z.string(),
  showDueDate: z.boolean(),
  allowClientFeedback: z.boolean(),
  tasks: z.array(zProjectPortalPublicTask).max(PROJECT_PORTAL_TASKS_MAX),
});

export const zProjectPortalPublicView = z.union([
  zProjectPortalPublicViewOtpRequired,
  zProjectPortalPublicViewOpen,
]);
export type ProjectPortalPublicView = z.infer<typeof zProjectPortalPublicView>;

export const PROJECT_PORTAL_LINK_STATES = ['live', 'expired', 'revoked'] as const;
export type ProjectPortalLinkState = (typeof PROJECT_PORTAL_LINK_STATES)[number];

export const zProjectPortalTaskItem = z.strictObject({
  id: zId,
  portalLinkId: zId,
  projectId: zId,
  taskId: zId,
  clientTitle: z.string().nullable(),
  clientSummary: z.string().nullable(),
  sortOrder: z.number().int(),
  addedBy: zId.nullable(),
  taskTitle: z.string().nullable(),
  taskStatus: zTaskStatus.nullable(),
  taskDue: z.string().nullable(),
  hiddenByLegalEntity: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectPortalTaskItem = z.infer<typeof zProjectPortalTaskItem>;

export const zProjectPortalLinkItem = z.strictObject({
  id: zId,
  projectId: zId,
  label: z.string(),
  allowedEmails: z.array(z.string()).nullable(),
  allowClientFeedback: z.boolean(),
  showDueDate: z.boolean(),
  state: z.enum(PROJECT_PORTAL_LINK_STATES),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  canManage: z.boolean(),
  tasks: z.array(zProjectPortalTaskItem),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectPortalLinkItem = z.infer<typeof zProjectPortalLinkItem>;

export const zProjectPortalLinkListInput = z.strictObject({
  projectId: zId,
});
export type ProjectPortalLinkListInput = z.infer<typeof zProjectPortalLinkListInput>;

export const zProjectPortalLinkListResult = z.strictObject({
  projectId: zId,
  canWrite: z.boolean(),
  canManage: z.boolean(),
  links: z.array(zProjectPortalLinkItem),
  // The tasks of the project that came from a meeting (directly, through a recurring series of one, or from a roadmap item a meeting signal supports): the public page shows them only under a client title, so the forms say a client title is required (#6123).
  clientTitleRequiredTaskIds: z.array(zId).max(1000).optional(),
});
export type ProjectPortalLinkListResult = z.infer<typeof zProjectPortalLinkListResult>;

export const zProjectPortalLinkCreateInput = z.strictObject({
  projectId: zId,
  label: zProjectPortalLabel,
  expiresInDays: zProjectPortalExpiryDays.default(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT),
  showDueDate: z.boolean().default(true),
  allowClientFeedback: z.boolean().default(false),
  allowedEmails: zProjectPortalAllowedEmails.optional(),
});
export type ProjectPortalLinkCreateInput = z.input<typeof zProjectPortalLinkCreateInput>;

export const zProjectPortalLinkCreateResult = z.strictObject({
  link: zProjectPortalLinkItem,
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
  portalPath: z.string(),
});
export type ProjectPortalLinkCreateResult = z.infer<typeof zProjectPortalLinkCreateResult>;

export const zProjectPortalLinkUpdateInput = z.strictObject({
  portalLinkId: zId,
  label: zProjectPortalLabel.optional(),
  expiresInDays: zProjectPortalExpiryDays.optional(),
  showDueDate: z.boolean().optional(),
  allowClientFeedback: z.boolean().optional(),
  allowedEmails: zProjectPortalAllowedEmails.nullable().optional(),
});
export type ProjectPortalLinkUpdateInput = z.input<typeof zProjectPortalLinkUpdateInput>;

export const zProjectPortalLinkMutateResult = z.strictObject({
  link: zProjectPortalLinkItem,
});
export type ProjectPortalLinkMutateResult = z.infer<typeof zProjectPortalLinkMutateResult>;

export const zProjectPortalLinkRotateInput = z.strictObject({
  portalLinkId: zId,
  expiresInDays: zProjectPortalExpiryDays.optional(),
});
export type ProjectPortalLinkRotateInput = z.input<typeof zProjectPortalLinkRotateInput>;

export const zProjectPortalLinkRevokeInput = z.strictObject({
  portalLinkId: zId,
});
export type ProjectPortalLinkRevokeInput = z.infer<typeof zProjectPortalLinkRevokeInput>;

export const zProjectPortalTaskAddInput = z.strictObject({
  portalLinkId: zId,
  taskId: zId,
  clientTitle: zProjectPortalTaskClientTitle.nullable().optional(),
  clientSummary: zProjectPortalTaskClientSummary.nullable().optional(),
});
export type ProjectPortalTaskAddInput = z.input<typeof zProjectPortalTaskAddInput>;

export const zProjectPortalTaskUpdateInput = z.strictObject({
  portalTaskId: zId,
  clientTitle: zProjectPortalTaskClientTitle.nullable().optional(),
  clientSummary: zProjectPortalTaskClientSummary.nullable().optional(),
});
export type ProjectPortalTaskUpdateInput = z.input<typeof zProjectPortalTaskUpdateInput>;

export const zProjectPortalTaskMutateResult = z.strictObject({
  portalTask: zProjectPortalTaskItem,
});
export type ProjectPortalTaskMutateResult = z.infer<typeof zProjectPortalTaskMutateResult>;

export const zProjectPortalTaskRemoveInput = z.strictObject({
  portalTaskId: zId,
});
export type ProjectPortalTaskRemoveInput = z.infer<typeof zProjectPortalTaskRemoveInput>;

export const zProjectPortalTaskRemoveResult = z.strictObject({
  portalTaskId: zId,
  removed: z.boolean(),
});
export type ProjectPortalTaskRemoveResult = z.infer<typeof zProjectPortalTaskRemoveResult>;

export const zProjectPortalTaskReorderInput = z.strictObject({
  portalLinkId: zId,
  portalTaskIds: z.array(zId).min(1).max(PROJECT_PORTAL_TASKS_MAX),
});
export type ProjectPortalTaskReorderInput = z.infer<typeof zProjectPortalTaskReorderInput>;

export const zProjectPortalTaskReorderResult = z.strictObject({
  portalLinkId: zId,
  tasks: z.array(zProjectPortalTaskItem),
});
export type ProjectPortalTaskReorderResult = z.infer<typeof zProjectPortalTaskReorderResult>;
