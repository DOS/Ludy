// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding SOP Packs contract (Wave 34D Slice 1, Refs #10619).
// Role-based bundles of shared ('org') SOP notes assigned to org members with live completion
// computed directly against ludy_notes.note_read_ack (notes.sop.acknowledge).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const SOP_ONBOARDING_PACKS_MAX = 100;
export const SOP_ONBOARDING_PACK_ITEMS_MAX = 50;
export const SOP_ONBOARDING_PACK_TITLE_MAX = 160;
export const SOP_ONBOARDING_PACK_DESC_MAX = 2000;
export const SOP_ONBOARDING_PACK_ROLE_MAX = 80;

const noNul = (s: string) => !s.includes('\u0000');

export const SOP_ONBOARDING_ITEM_STATUSES = ['acknowledged', 'outdated', 'pending'] as const;
export type SopOnboardingItemStatus = (typeof SOP_ONBOARDING_ITEM_STATUSES)[number];
export const zSopOnboardingItemStatus = z.enum(SOP_ONBOARDING_ITEM_STATUSES);

export const zSopOnboardingPackTitle = z
  .string()
  .trim()
  .min(1)
  .max(SOP_ONBOARDING_PACK_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zSopOnboardingPackDescription = z
  .string()
  .trim()
  .max(SOP_ONBOARDING_PACK_DESC_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zSopOnboardingPackRoleLabel = z
  .string()
  .trim()
  .min(1)
  .max(SOP_ONBOARDING_PACK_ROLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zSopOnboardingPackItemInput = z.strictObject({
  noteId: zId,
  required: z.boolean().optional(),
});
export type SopOnboardingPackItemInput = z.infer<typeof zSopOnboardingPackItemInput>;

export const zSopOnboardingPackCreate = z.strictObject({
  title: zSopOnboardingPackTitle,
  description: zSopOnboardingPackDescription.nullable().optional(),
  roleLabel: zSopOnboardingPackRoleLabel.nullable().optional(),
  active: z.boolean().optional(),
  items: z.array(zSopOnboardingPackItemInput).max(SOP_ONBOARDING_PACK_ITEMS_MAX).optional(),
});
export type SopOnboardingPackCreate = z.infer<typeof zSopOnboardingPackCreate>;

export const zSopOnboardingPackUpdate = z.strictObject({
  packId: zId,
  title: zSopOnboardingPackTitle.optional(),
  description: zSopOnboardingPackDescription.nullable().optional(),
  roleLabel: zSopOnboardingPackRoleLabel.nullable().optional(),
  active: z.boolean().optional(),
  items: z.array(zSopOnboardingPackItemInput).max(SOP_ONBOARDING_PACK_ITEMS_MAX).optional(),
});
export type SopOnboardingPackUpdate = z.infer<typeof zSopOnboardingPackUpdate>;

export const zSopOnboardingPackRef = z.strictObject({
  packId: zId,
});
export type SopOnboardingPackRef = z.infer<typeof zSopOnboardingPackRef>;

export const zSopOnboardingPackAssign = z.strictObject({
  packId: zId,
  assigneeUserIds: z.array(zId).min(1).max(50),
  dueOn: zLocalDate.nullable().optional(),
});
export type SopOnboardingPackAssign = z.infer<typeof zSopOnboardingPackAssign>;

export const zSopOnboardingPackUnassign = z.strictObject({
  packId: zId,
  assigneeUserId: zId,
});
export type SopOnboardingPackUnassign = z.infer<typeof zSopOnboardingPackUnassign>;

export const zSopOnboardingPackListInput = z.strictObject({
  includeInactive: z.boolean().optional(),
});
export type SopOnboardingPackListInput = z.infer<typeof zSopOnboardingPackListInput>;

export const zSopOnboardingPackItem = z.strictObject({
  id: zId,
  noteId: zId,
  title: z.string(),
  revision: z.number().int().positive(),
  sopStatus: z.string().nullable(),
  position: z.number().int().min(0),
  required: z.boolean(),
});
export type SopOnboardingPackItem = z.infer<typeof zSopOnboardingPackItem>;

export const zSopOnboardingPackSummary = z.strictObject({
  id: zId,
  title: z.string(),
  description: z.string().nullable(),
  roleLabel: z.string().nullable(),
  active: z.boolean(),
  itemCount: z.number().int().min(0),
  requiredItemCount: z.number().int().min(0),
  assigneeCount: z.number().int().min(0),
  items: z.array(zSopOnboardingPackItem),
  createdBy: zId,
  updatedBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SopOnboardingPackSummary = z.infer<typeof zSopOnboardingPackSummary>;

export const zSopOnboardingPackWritten = z.strictObject({
  pack: zSopOnboardingPackSummary,
});
export type SopOnboardingPackWritten = z.infer<typeof zSopOnboardingPackWritten>;

export const zSopOnboardingPackDeleted = z.strictObject({
  packId: zId,
  deleted: z.literal(true),
});
export type SopOnboardingPackDeleted = z.infer<typeof zSopOnboardingPackDeleted>;

export const zSopOnboardingAssignmentItem = z.strictObject({
  id: zId,
  packId: zId,
  assigneeUserId: zId,
  assignedBy: zId,
  dueOn: zLocalDate.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SopOnboardingAssignmentItem = z.infer<typeof zSopOnboardingAssignmentItem>;

export const zSopOnboardingPackAssigned = z.strictObject({
  packId: zId,
  assignments: z.array(zSopOnboardingAssignmentItem),
});
export type SopOnboardingPackAssigned = z.infer<typeof zSopOnboardingPackAssigned>;

export const zSopOnboardingPackUnassigned = z.strictObject({
  packId: zId,
  assigneeUserId: zId,
  removed: z.boolean(),
});
export type SopOnboardingPackUnassigned = z.infer<typeof zSopOnboardingPackUnassigned>;

export const zSopOnboardingItemProgress = z.strictObject({
  noteId: zId,
  title: z.string(),
  position: z.number().int().min(0),
  required: z.boolean(),
  currentRevision: z.number().int().positive(),
  acknowledgedRevision: z.number().int().positive().nullable(),
  acknowledgedAt: z.string().nullable(),
  status: zSopOnboardingItemStatus,
});
export type SopOnboardingItemProgress = z.infer<typeof zSopOnboardingItemProgress>;

export const zSopOnboardingAssigneeProgress = z.strictObject({
  assignmentId: zId,
  assigneeUserId: zId,
  assigneeName: z.string().nullable(),
  dueOn: zLocalDate.nullable(),
  assignedAt: z.string(),
  totalItems: z.number().int().min(0),
  requiredItems: z.number().int().min(0),
  acknowledgedCount: z.number().int().min(0),
  requiredAcknowledgedCount: z.number().int().min(0),
  outdatedCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  completed: z.boolean(),
  items: z.array(zSopOnboardingItemProgress),
});
export type SopOnboardingAssigneeProgress = z.infer<typeof zSopOnboardingAssigneeProgress>;

export const zSopOnboardingPackProgress = z.strictObject({
  pack: zSopOnboardingPackSummary,
  assignees: z.array(zSopOnboardingAssigneeProgress),
});
export type SopOnboardingPackProgress = z.infer<typeof zSopOnboardingPackProgress>;

export const zSopOnboardingMyPendingPack = z.strictObject({
  assignmentId: zId,
  packId: zId,
  title: z.string(),
  description: z.string().nullable(),
  roleLabel: z.string().nullable(),
  dueOn: zLocalDate.nullable(),
  assignedAt: z.string(),
  totalItems: z.number().int().min(0),
  requiredItems: z.number().int().min(0),
  acknowledgedCount: z.number().int().min(0),
  requiredAcknowledgedCount: z.number().int().min(0),
  outdatedCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  completed: z.boolean(),
  items: z.array(zSopOnboardingItemProgress),
});
export type SopOnboardingMyPendingPack = z.infer<typeof zSopOnboardingMyPendingPack>;

export const zSopOnboardingMyPendingResult = z.strictObject({
  packs: z.array(zSopOnboardingMyPendingPack),
});
export type SopOnboardingMyPendingResult = z.infer<typeof zSopOnboardingMyPendingResult>;
