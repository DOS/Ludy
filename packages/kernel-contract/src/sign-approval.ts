// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { zId } from './schemas.ts';

export const SIGN_MAX_APPROVERS = 5;

export const SIGN_APPROVAL_MODES = ['sequential', 'all', 'any'] as const;
export const zSignApprovalMode = z.enum(SIGN_APPROVAL_MODES);
export type SignApprovalMode = z.infer<typeof zSignApprovalMode>;

export const SIGN_APPROVAL_STATUSES = ['none', 'pending', 'approved', 'changes_requested'] as const;
export const zSignApprovalStatus = z.enum(SIGN_APPROVAL_STATUSES);
export type SignApprovalStatus = z.infer<typeof zSignApprovalStatus>;

export const SIGN_APPROVAL_STEP_STATUSES = [
  'configured',
  'waiting',
  'pending',
  'approved',
  'changes_requested',
  'skipped',
  'withdrawn',
] as const;
export const zSignApprovalStepStatus = z.enum(SIGN_APPROVAL_STEP_STATUSES);
export type SignApprovalStepStatus = z.infer<typeof zSignApprovalStepStatus>;

export const zSignApproverConfigItem = z.strictObject({
  userId: zId,
  stepOrder: z.number().int().min(1).max(SIGN_MAX_APPROVERS),
});

export const zSignApprovalStepRecord = z.strictObject({
  id: zId,
  round: z.number().int().nonnegative(),
  stepOrder: z.number().int().min(1).max(SIGN_MAX_APPROVERS),
  approverUserId: zId,
  approverName: z.string(),
  status: zSignApprovalStepStatus,
  decisionNote: z.string().nullable(),
  decidedAt: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SignApprovalStepRecord = z.infer<typeof zSignApprovalStepRecord>;

export const zSignTemplateApproverRecord = z.strictObject({
  id: zId,
  stepOrder: z.number().int().min(1).max(SIGN_MAX_APPROVERS),
  approverUserId: zId,
  approverName: z.string(),
});
export type SignTemplateApproverRecord = z.infer<typeof zSignTemplateApproverRecord>;

export const zSignTemplateApproversSetInput = z.strictObject({
  templateId: zId,
  approvalMode: zSignApprovalMode.default('sequential'),
  approvers: z.array(zSignApproverConfigItem).max(SIGN_MAX_APPROVERS),
});
export type SignTemplateApproversSetInput = z.infer<typeof zSignTemplateApproversSetInput>;

export const zSignTemplateApproversSetResult = z.strictObject({
  templateId: zId,
  approvalMode: zSignApprovalMode,
  approvers: z.array(zSignTemplateApproverRecord),
  version: z.number().int(),
});
export type SignTemplateApproversSetResult = z.infer<typeof zSignTemplateApproversSetResult>;

export const zSignEnvelopeApprovalConfigureInput = z.strictObject({
  envelopeId: zId,
  approvalMode: zSignApprovalMode.default('sequential'),
  approvers: z.array(zSignApproverConfigItem).max(SIGN_MAX_APPROVERS),
});
export type SignEnvelopeApprovalConfigureInput = z.infer<typeof zSignEnvelopeApprovalConfigureInput>;

export const zSignEnvelopeApprovalRequestInput = z.strictObject({
  envelopeId: zId,
  approvalMode: zSignApprovalMode.optional(),
  approvers: z.array(zSignApproverConfigItem).min(1).max(SIGN_MAX_APPROVERS).optional(),
});
export type SignEnvelopeApprovalRequestInput = z.infer<typeof zSignEnvelopeApprovalRequestInput>;

export const zSignEnvelopeApprovalDecideInput = z.strictObject({
  envelopeId: zId,
  decision: z.enum(['approve', 'request_changes']),
  note: z.string().trim().max(1000).nullable().optional(),
  expectedRound: z.number().int().positive().optional(),
  stepId: zId.optional(),
});
export type SignEnvelopeApprovalDecideInput = z.infer<typeof zSignEnvelopeApprovalDecideInput>;

export const zSignEnvelopeApprovalWithdrawInput = z.strictObject({
  envelopeId: zId,
});
export type SignEnvelopeApprovalWithdrawInput = z.infer<typeof zSignEnvelopeApprovalWithdrawInput>;

export const zSignEnvelopeApprovalReopenInput = z.strictObject({
  envelopeId: zId,
});
export type SignEnvelopeApprovalReopenInput = z.infer<typeof zSignEnvelopeApprovalReopenInput>;

export const zSignEnvelopeApprovalListInput = z.strictObject({
  envelopeId: zId,
});
export type SignEnvelopeApprovalListInput = z.infer<typeof zSignEnvelopeApprovalListInput>;

export const zSignEnvelopeApprovalRound = z.strictObject({
  round: z.number().int().positive(),
  steps: z.array(zSignApprovalStepRecord),
});

export const zSignEnvelopeApprovalStateResult = z.strictObject({
  envelopeId: zId,
  approvalMode: zSignApprovalMode,
  approvalStatus: zSignApprovalStatus,
  approvalRound: z.number().int().nonnegative(),
  approvalContentHash: z.string().nullable(),
  approvalRequestedAt: z.string().nullable(),
  approvalRequestedBy: zId.nullable(),
  approvalDecidedAt: z.string().nullable(),
  contentChangedSinceApproval: z.boolean(),
  thresholdRequired: z.boolean(),
  thresholdVnd: z.string().nullable(),
  contractValueVnd: z.string().nullable(),
  ownerAdminApproved: z.boolean(),
  configuredApprovers: z.array(zSignApprovalStepRecord),
  currentRoundSteps: z.array(zSignApprovalStepRecord),
  rounds: z.array(zSignEnvelopeApprovalRound),
  version: z.number().int(),
});
export type SignEnvelopeApprovalStateResult = z.infer<typeof zSignEnvelopeApprovalStateResult>;

export const SIGN_APPROVAL_BRIEF_AI_STATUSES = ['used', 'off', 'budget', 'busy', 'no_text', 'failed'] as const;
export type SignApprovalBriefAiStatus = (typeof SIGN_APPROVAL_BRIEF_AI_STATUSES)[number];

export const zSignApprovalBriefCheckItem = z.strictObject({
  kind: z.enum(['pages', 'signers', 'fields', 'deposit', 'playbook', 'kyc', 'confidentiality']),
  ok: z.boolean(),
  label: z.string(),
});
export type SignApprovalBriefCheckItem = z.infer<typeof zSignApprovalBriefCheckItem>;

export const zSignApprovalBriefHighlight = z.strictObject({
  label: z.string(),
  value: z.string(),
  quote: z.string(),
  docIndex: z.number().int().positive().default(1),
  pageNumber: z.number().int().positive(),
});
export type SignApprovalBriefHighlight = z.infer<typeof zSignApprovalBriefHighlight>;

export const zSignApprovalBriefInput = z.strictObject({
  envelopeId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type SignApprovalBriefInput = z.infer<typeof zSignApprovalBriefInput>;

export const zSignApprovalBriefResult = z.strictObject({
  envelopeId: zId,
  approvalStatus: zSignApprovalStatus,
  approvalMode: zSignApprovalMode,
  approvalRound: z.number().int().nonnegative(),
  approvalContentHash: z.string(),
  currentContentHash: z.string(),
  contentChangedSinceApproval: z.boolean(),
  sourceKind: z.string(),
  title: z.string(),
  documentCount: z.number().int().nonnegative(),
  signerCount: z.number().int().nonnegative(),
  fieldCount: z.number().int().nonnegative(),
  depositConfigured: z.boolean(),
  depositAmount: z.string().nullable(),
  depositCurrency: z.string().nullable(),
  deterministicChecks: z.array(zSignApprovalBriefCheckItem),
  aiStatus: z.enum(SIGN_APPROVAL_BRIEF_AI_STATUSES),
  aiSummary: z.string().nullable(),
  aiHighlights: z.array(zSignApprovalBriefHighlight),
  proposedByAi: z.boolean(),
  warning: z.string().nullable(),
  costDisplay: z.string().nullable(),
});
export type SignApprovalBriefResult = z.infer<typeof zSignApprovalBriefResult>;
