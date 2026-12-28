// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for the AI Coworker 6-Section Employee Profile and per-org Company Playbooks/SOP (#13441, Refs #13379).
import { z } from 'zod';
import { COWORKER_KEYS } from './coworkers.ts';
import {
  zAgentBudget,
  zAgentRisk,
  zAgentScope,
  zAgentStatus,
  zAiMeter,
  zId,
  zProposalStatus,
  zSignatureStatus,
} from './schemas.ts';

export const AGENT_PLAYBOOK_TITLE_MAX = 120;
export const AGENT_PLAYBOOK_INSTRUCTIONS_MAX = 4000;

export const AGENT_PROFILE_LIVE_STATUSES = ['active', 'waiting_approval', 'paused', 'not_hired'] as const;
export type AgentProfileLiveStatus = (typeof AGENT_PROFILE_LIVE_STATUSES)[number];
export const zAgentProfileLiveStatus = z.enum(AGENT_PROFILE_LIVE_STATUSES);

export const AGENT_PROFILE_STOP_STATES = ['running', 'partial', 'stopped'] as const;
export type AgentProfileStopState = (typeof AGENT_PROFILE_STOP_STATES)[number];
export const zAgentProfileStopState = z.enum(AGENT_PROFILE_STOP_STATES);

export const AGENT_PROFILE_ENTITLEMENT_STATUSES = ['active', 'disabled', 'suspended', 'included', 'not_hired'] as const;
export type AgentProfileEntitlementStatus = (typeof AGENT_PROFILE_ENTITLEMENT_STATUSES)[number];
export const zAgentProfileEntitlementStatus = z.enum(AGENT_PROFILE_ENTITLEMENT_STATUSES);

export const AGENT_PROFILE_ACTIVITY_CATEGORIES = ['step', 'proposal', 'run', 'playbook'] as const;
export type AgentProfileActivityCategory = (typeof AGENT_PROFILE_ACTIVITY_CATEGORIES)[number];
export const zAgentProfileActivityCategory = z.enum(AGENT_PROFILE_ACTIVITY_CATEGORIES);

export const zAgentPlaybookCoworkerKey = z.enum(COWORKER_KEYS);
export type AgentPlaybookCoworkerKeyContract = z.infer<typeof zAgentPlaybookCoworkerKey>;

export const zAgentPlaybookUpsertCommandInput = z.strictObject({
  coworkerKey: zAgentPlaybookCoworkerKey,
  title: z.string().trim().min(1).max(AGENT_PLAYBOOK_TITLE_MAX),
  instructions: z.string().max(AGENT_PLAYBOOK_INSTRUCTIONS_MAX),
});
export type AgentPlaybookUpsertCommandInput = z.infer<typeof zAgentPlaybookUpsertCommandInput>;

export const zAgentPlaybookUpsertInput = z.strictObject({
  coworkerKey: zAgentPlaybookCoworkerKey,
  title: z.string().trim().min(1).max(AGENT_PLAYBOOK_TITLE_MAX),
  instructions: z.string().max(AGENT_PLAYBOOK_INSTRUCTIONS_MAX),
  idempotencyKey: zId,
});
export type AgentPlaybookUpsertInput = z.infer<typeof zAgentPlaybookUpsertInput>;

export const zAgentPlaybookView = z.object({
  id: zId,
  coworkerKey: zAgentPlaybookCoworkerKey,
  title: z.string(),
  instructions: z.string(),
  version: z.number().int().positive(),
  updatedBy: zId.nullable(),
  updatedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentPlaybookView = z.infer<typeof zAgentPlaybookView>;

export const zAgentPlaybookRuntimeView = z.object({
  id: zId,
  coworkerKey: zAgentPlaybookCoworkerKey,
  title: z.string(),
  instructions: z.string(),
  version: z.number().int().positive(),
  updatedAt: z.string(),
});
export type AgentPlaybookRuntimeView = z.infer<typeof zAgentPlaybookRuntimeView>;

export const zAgentProfileInput = z.strictObject({
  coworkerKey: zAgentPlaybookCoworkerKey,
});
export type AgentProfileInput = z.infer<typeof zAgentProfileInput>;

export const zAgentProfileAgentItem = z.object({
  id: zId,
  templateKey: z.string(),
  displayName: z.string(),
  status: zAgentStatus,
  maxRisk: zAgentRisk,
  dailyRunCap: z.number().int().nonnegative(),
  runsToday: z.number().int().nonnegative(),
  positionId: zId.nullable(),
  positionTitle: z.string().nullable(),
  module: z.string(),
  roleKey: z.string(),
  reportsToPositionId: zId.nullable(),
  reportsToName: z.string().nullable(),
  leScope: z.array(z.string()),
});
export type AgentProfileAgentItem = z.infer<typeof zAgentProfileAgentItem>;

export const zAgentProfileKillSwitch = z.object({
  id: zId,
  scope: zAgentScope,
  target: z.string(),
  reason: z.string().nullable(),
  engagedAt: z.string(),
});
export type AgentProfileKillSwitch = z.infer<typeof zAgentProfileKillSwitch>;

export const zAgentProfileRoutine = z.object({
  id: z.string(),
  name: z.string(),
  cadence: z.string(),
  status: z.enum(['active', 'paused', 'draft']),
  lastRunAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
});
export type AgentProfileRoutine = z.infer<typeof zAgentProfileRoutine>;

export const zAgentProfileApprovalBlockReason = z.enum(['ok', 'not_pending', 'not_eligible', 'four_eyes']);
export type AgentProfileApprovalBlockReason = z.infer<typeof zAgentProfileApprovalBlockReason>;

export const zAgentProfilePendingProposal = z.object({
  id: zId,
  kind: z.string(),
  command: z.string(),
  title: z.string(),
  revision: z.number().int().positive(),
  status: zProposalStatus,
  legalEntityId: zId.nullable(),
  createdAt: z.string(),
  failedChecks: z.number().int().nonnegative(),
  warnChecks: z.number().int().nonnegative(),
  anomalyChecks: z.number().int().nonnegative(),
  unclassifiedLines: z.number().int().nonnegative(),
  duplicateOf: zId.nullable(),
  costObjectsCount: z.number().int().nonnegative(),
  signatureStatus: zSignatureStatus.nullable(),
  singleApprovalOnly: z.boolean(),
  canApprove: z.boolean(),
  approvalBlockReason: zAgentProfileApprovalBlockReason,
  selfApproved: z.boolean(),
  requestedByAgentName: z.string().nullable(),
});
export type AgentProfilePendingProposal = z.infer<typeof zAgentProfilePendingProposal>;

export const zAgentProfileActivityItem = z.object({
  id: z.string(),
  category: zAgentProfileActivityCategory,
  kind: z.string(),
  status: z.string(),
  summary: z.string(),
  occurredAt: z.string(),
  subjectType: z.string().nullable(),
  subjectId: z.string().nullable(),
});
export type AgentProfileActivityItem = z.infer<typeof zAgentProfileActivityItem>;

export const zAgentProfile = z.object({
  aiOn: z.boolean(),
  coworkerKey: zAgentPlaybookCoworkerKey,
  defaultName: z.string(),
  displayName: z.string(),
  primaryAgentId: zId.nullable(),
  primaryModule: z.string().nullable(),
  meterModule: z.string().nullable(),
  modules: z.array(z.string()),
  reportsToCoordinator: z.boolean(),
  owners: z.array(
    z.object({
      userId: zId,
      displayName: z.string().nullable(),
      email: z.string().nullable(),
    }),
  ),
  entitlementStatus: zAgentProfileEntitlementStatus,
  liveStatus: zAgentProfileLiveStatus,
  stopState: zAgentProfileStopState,
  pauseTarget: z
    .object({
      scope: zAgentScope,
      target: z.string(),
      label: z.string().nullable(),
    })
    .nullable(),
  canManage: z.boolean(),
  canPause: z.boolean(),
  canEditPlaybook: z.boolean(),
  agents: z.array(zAgentProfileAgentItem),
  killSwitches: z.array(zAgentProfileKillSwitch),
  scope: z.object({
    modules: z.array(z.string()),
    legalEntities: z.array(z.object({ id: zId, name: z.string() })),
    wholeOrgScope: z.boolean(),
    dailyRunCap: z.number().int().nonnegative(),
    runsToday: z.number().int().nonnegative(),
    maxRisk: zAgentRisk.nullable(),
  }),
  meter: zAiMeter,
  budgets: z.array(zAgentBudget).nullable(),
  playbook: zAgentPlaybookView.nullable(),
  routines: z.array(zAgentProfileRoutine),
  kpis: z.object({
    pendingApprovalsCount: z.number().int().nonnegative(),
    runs7d: z.number().int().nonnegative(),
    runs30d: z.number().int().nonnegative(),
    proposalsDecided7d: z.number().int().nonnegative(),
    proposalsDecided30d: z.number().int().nonnegative(),
    tasksDone7d: z.number().int().nonnegative(),
    tasksDone30d: z.number().int().nonnegative(),
  }),
  pendingProposals: z.array(zAgentProfilePendingProposal),
  activity: z.array(zAgentProfileActivityItem),
});
export type AgentProfile = z.infer<typeof zAgentProfile>;
