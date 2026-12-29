// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 Slice 4 contracts: personal topic channels / workstreams and right-side Outputs/Files tab (#13588, Refs #13271).
import { z } from 'zod';
import { COWORKER_KEYS } from './coworkers.ts';
import { zId } from './schemas.ts';

export const VY_CHANNEL_NAME_MAX_LEN = 80;

export const VY_CHANNEL_SCOPE_APPS = [
  'finance',
  'crm',
  'projects',
  'hr',
  'social',
  'ads',
  'sign',
  'meetings',
  'notes',
  'mail',
  'messenger',
  'email',
  'analytics',
  'conversations',
] as const;
export type VyChannelScopeApp = (typeof VY_CHANNEL_SCOPE_APPS)[number];
export const zVyChannelScopeApp = z.enum(VY_CHANNEL_SCOPE_APPS);

export const zVyChannelView = z.object({
  id: zId,
  name: z
    .string()
    .min(1)
    .max(VY_CHANNEL_NAME_MAX_LEN * 2)
    .refine(
      (v) => {
        const len = [...v.trim()].length;
        return len >= 1 && len <= VY_CHANNEL_NAME_MAX_LEN;
      },
      `channel name must be 1 to ${VY_CHANNEL_NAME_MAX_LEN} Unicode characters`,
    ),
  scopeProjectId: zId.nullable(),
  scopeApp: zVyChannelScopeApp.nullable(),
  archivedAt: z.string().nullable(),
  threadCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type VyChannelView = z.infer<typeof zVyChannelView>;

export const zVyChannelListInput = z.object({
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type VyChannelListInput = z.infer<typeof zVyChannelListInput>;

export const zVyChannelListResult = z.object({
  channels: z.array(zVyChannelView),
  hasMore: z.boolean(),
});
export type VyChannelListResult = z.infer<typeof zVyChannelListResult>;

export const zVyChannelCreateInput = z.object({
  name: z.string().min(1).max(200),
  scopeProjectId: zId.nullable().optional(),
  scopeApp: zVyChannelScopeApp.nullable().optional(),
});
export type VyChannelCreateInput = z.infer<typeof zVyChannelCreateInput>;

export const zVyChannelUpdateInput = z
  .object({
    channelId: zId,
    name: z.string().min(1).max(200).optional(),
    scopeProjectId: zId.nullable().optional(),
    scopeApp: zVyChannelScopeApp.nullable().optional(),
    archived: z.boolean().optional(),
  })
  .refine(
    (val) =>
      val.name !== undefined ||
      val.scopeProjectId !== undefined ||
      val.scopeApp !== undefined ||
      val.archived !== undefined,
    'at least one field (name, scopeProjectId, scopeApp, or archived) is required',
  );
export type VyChannelUpdateInput = z.infer<typeof zVyChannelUpdateInput>;

export const zVyChannelArchiveInput = z.object({
  channelId: zId,
});
export type VyChannelArchiveInput = z.infer<typeof zVyChannelArchiveInput>;

export const zVyChannelAssignThreadInput = z.object({
  threadId: zId,
  channelId: zId.nullable(),
});
export type VyChannelAssignThreadInput = z.infer<typeof zVyChannelAssignThreadInput>;

export const zVyChannelAssignThreadResult = z.object({
  threadId: zId,
  channelId: zId.nullable(),
});
export type VyChannelAssignThreadResult = z.infer<typeof zVyChannelAssignThreadResult>;

export const VY_OUTPUT_KINDS = ['attachment', 'proposal_draft'] as const;
export type VyOutputKind = (typeof VY_OUTPUT_KINDS)[number];
export const zVyOutputKind = z.enum(VY_OUTPUT_KINDS);

export const VY_OUTPUT_FILTERS = ['all', 'attachment', 'proposal_draft'] as const;
export type VyOutputFilter = (typeof VY_OUTPUT_FILTERS)[number];
export const zVyOutputFilter = z.enum(VY_OUTPUT_FILTERS);

export const zVyOutputsListInput = z.object({
  channelId: zId.optional(),
  threadId: zId.optional(),
  kind: zVyOutputFilter.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type VyOutputsListInput = z.infer<typeof zVyOutputsListInput>;

export const zVyOutputItem = z.object({
  id: z.string().min(1).max(120),
  kind: zVyOutputKind,
  title: z.string().min(1).max(300),
  subtitle: z.string().max(300).nullable(),
  contentType: z.string().max(128).nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  status: z.string().min(1).max(64),
  extractionStatus: z.string().max(32).nullable(),
  suggestedWorkflows: z.array(z.string().max(64)),
  threadId: zId.nullable(),
  channelId: zId.nullable(),
  proposalId: zId.nullable(),
  proposalKind: z.string().max(80).nullable(),
  coworkerKey: z.enum(COWORKER_KEYS).nullable(),
  coworkerName: z.string().max(200).nullable(),
  deepLink: z.string().max(300).nullable(),
  aiGenerated: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type VyOutputItem = z.infer<typeof zVyOutputItem>;

export const zVyOutputsListResult = z.object({
  items: z.array(zVyOutputItem),
  counts: z.object({
    all: z.number().int().nonnegative(),
    attachment: z.number().int().nonnegative(),
    proposal_draft: z.number().int().nonnegative(),
  }),
});
export type VyOutputsListResult = z.infer<typeof zVyOutputsListResult>;
