// SPDX-License-Identifier: AGPL-3.0-only
// Vy Workspace v2 Activity/Tasks lifecycle rail and progress timeline drawer contracts (#13279, Refs #13271).
import { z } from 'zod';
import { COWORKER_KEYS } from './coworkers.ts';
import { zExternalMcpProposalView } from './external-mcp.ts';
import { zId, zInboxDetail, zTaskStatus } from './schemas.ts';

export const VY_ACTIVITY_FILTERS = ['all', 'active', 'suggested', 'completed'] as const;
export type VyActivityFilter = (typeof VY_ACTIVITY_FILTERS)[number];

export const VY_ACTIVITY_GROUPS = ['active', 'suggested', 'completed'] as const;
export type VyActivityGroup = (typeof VY_ACTIVITY_GROUPS)[number];

export const VY_ACTIVITY_SUBJECT_TYPES = [
  'task',
  'proposal',
  'external_mcp_action',
  'routine_run',
  'today_signal',
  'hr_watch',
] as const;
export type VyActivitySubjectType = (typeof VY_ACTIVITY_SUBJECT_TYPES)[number];

export const VY_ACTIVITY_DETAIL_SUBJECT_TYPES = [
  'task',
  'proposal',
  'external_mcp_action',
  'routine_run',
] as const;
export type VyActivityDetailSubjectType = (typeof VY_ACTIVITY_DETAIL_SUBJECT_TYPES)[number];

export const VY_ACTIVITY_LIFECYCLE_STATUSES = [
  'suggested',
  'started',
  'working',
  'needs_attention',
  'ready_for_review',
  'approved',
  'completed',
  'failed',
  'dismissed',
] as const;
export type VyActivityLifecycleStatus = (typeof VY_ACTIVITY_LIFECYCLE_STATUSES)[number];

export const VY_ACTIVITY_STEP_KINDS = [
  'started',
  'tool_run',
  'coworker_handoff',
  'checkpoint',
  'proposal_created',
  'human_decision',
  'completed',
  'failed',
] as const;
export type VyActivityStepKind = (typeof VY_ACTIVITY_STEP_KINDS)[number];

export const VY_ACTIVITY_STEP_STATUSES = [
  'done',
  'active',
  'needs_attention',
  'upcoming',
  'failed',
] as const;
export type VyActivityStepStatus = (typeof VY_ACTIVITY_STEP_STATUSES)[number];

export const zVyActivityFilter = z.enum(VY_ACTIVITY_FILTERS);
export const zVyActivityGroup = z.enum(VY_ACTIVITY_GROUPS);
export const zVyActivitySubjectType = z.enum(VY_ACTIVITY_SUBJECT_TYPES);
export const zVyActivityDetailSubjectType = z.enum(VY_ACTIVITY_DETAIL_SUBJECT_TYPES);
export const zVyActivityLifecycleStatus = z.enum(VY_ACTIVITY_LIFECYCLE_STATUSES);
export const zVyActivityStepKind = z.enum(VY_ACTIVITY_STEP_KINDS);
export const zVyActivityStepStatus = z.enum(VY_ACTIVITY_STEP_STATUSES);
const zActivityCoworkerKey = z.enum(COWORKER_KEYS);

export const zVyActivityListInput = z.object({
  filter: zVyActivityFilter.optional(),
  channelId: zId.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type VyActivityListInput = z.infer<typeof zVyActivityListInput>;

export const zVyActivityItem = z.object({
  id: z.string().min(1).max(120),
  subjectType: zVyActivitySubjectType,
  subjectId: z.string().min(1).max(120),
  group: zVyActivityGroup,
  lifecycleStatus: zVyActivityLifecycleStatus,
  title: z.string().min(1).max(300),
  titleKey: z.string().max(120).nullable().optional(),
  titleParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  coworkerKey: zActivityCoworkerKey.nullable(),
  coworkerName: z.string().max(200).nullable(),
  severity: z.enum(['info', 'warn', 'block']).nullable().optional(),
  amount: z.string().max(40).nullable().optional(),
  currency: z.string().max(10).nullable().optional(),
  dueAt: z.string().nullable().optional(),
  updatedAt: z.string(),
  count: z.number().int().positive().optional(),
  hasProposal: z.boolean(),
  proposalId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  linkedThreadId: zId.nullable().optional(),
  deepLink: z.string().max(300).nullable().optional(),
  inspectable: z.boolean(),
});
export type VyActivityItem = z.infer<typeof zVyActivityItem>;

export const zVyActivityListResult = z.object({
  items: z.array(zVyActivityItem),
  counts: z.object({
    all: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    suggested: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
  }),
});
export type VyActivityListResult = z.infer<typeof zVyActivityListResult>;

export const zVyTimelineStep = z.object({
  id: z.string().min(1).max(120),
  stepOrder: z.number().int().nonnegative(),
  kind: zVyActivityStepKind,
  status: zVyActivityStepStatus,
  coworkerKey: zActivityCoworkerKey.nullable(),
  coworkerName: z.string().max(200).nullable(),
  actorType: z.enum(['user', 'system', 'agent']),
  isCurrentUser: z.boolean().optional(),
  summary: z.string().min(1).max(300),
  occurredAt: z.string(),
  source: z.enum(['step', 'task', 'comment', 'ai_run', 'proposal_activity', 'external_mcp']),
  delegatedFromCoworker: zActivityCoworkerKey.nullable().optional(),
  delegatedToCoworker: zActivityCoworkerKey.nullable().optional(),
  delegationStatus: z.enum(['running', 'waiting_approval', 'completed', 'skipped_unhired', 'failed']).nullable().optional(),
  recordsReadCount: z.number().int().nonnegative().nullable().optional(),
  tokenCost: z.number().int().nonnegative().nullable().optional(),
  deepLink: z.string().max(300).nullable().optional(),
});
export type VyTimelineStep = z.infer<typeof zVyTimelineStep>;

export const zVySourceRecord = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(300),
  kind: z.string().min(1).max(64),
  href: z.string().max(300).nullable(),
});
export type VySourceRecord = z.infer<typeof zVySourceRecord>;

export const zVyActivityDetailInput = z.object({
  subjectType: zVyActivityDetailSubjectType,
  subjectId: zId,
});
export type VyActivityDetailInput = z.infer<typeof zVyActivityDetailInput>;

export const zVyActivityDetailResult = z.object({
  subjectType: zVyActivityDetailSubjectType,
  subjectId: zId,
  title: z.string().min(1).max(300),
  description: z.string().max(10000).nullable(),
  lifecycleStatus: zVyActivityLifecycleStatus,
  coworkerKey: zActivityCoworkerKey.nullable(),
  coworkerName: z.string().max(200).nullable(),
  dueAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  taskId: zId.nullable(),
  taskStatus: zTaskStatus.nullable(),
  proposalId: zId.nullable(),
  linkedThreadId: zId.nullable(),
  deepLink: z.string().max(300).nullable(),
  steps: z.array(zVyTimelineStep),
  embeddedProposal: zInboxDetail.nullable(),
  externalMcpProposal: zExternalMcpProposalView.nullable(),
  sourceRecords: z.array(zVySourceRecord),
});
export type VyActivityDetailResult = z.infer<typeof zVyActivityDetailResult>;
