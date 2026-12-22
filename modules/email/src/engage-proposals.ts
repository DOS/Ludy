// SPDX-License-Identifier: AGPL-3.0-only
// Proposal-only twins of the Email commands an AI coworker may ask for beyond a draft (#6441, #8187, #10763, epic #3857, E4 #3863; ADR-0051 decision 10, owner decision 2026-11-19, "Cho làm, việc lớn chờ duyệt"):
// sending an approved campaign, inviting a chat contact to double opt-in, proposing a new draft drip sequence, pausing an active sequence, and pausing a scheduled/sending campaign.
// A grant that holds `ludy.engage.write` calls `<command>_approved`; the call never runs, it leaves a pending proposal (tainted) that an owner or an admin approves in Ludy, and the approval runs the
// wrapped original command as that person. Every check of the original therefore runs at approval on live state.
import {
  lintEmailCampaignContent,
  markHiddenText,
  normalizeEmailSequenceTriggerConfig,
  zApprovedCall,
  zEmailSequenceCreateCall,
  type EmailSequenceStepInput,
  type EmailSequenceTriggerConfig,
  type EmailSequenceTriggerKind,
} from '@ludy/kernel-contract';
import { requireApprover } from '@ludy/kernel';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { emailCampaignPause, emailCampaignSchedule } from './campaigns.ts';
import { emailContactInvite } from './consent.ts';
import { emailSequencePause } from './sequences.ts';

// Keep serialized sequence steps strictly under the Inbox engage view cap (VALUE_MAX = 8000) so an approver always sees 100% of every step without truncation, even after hidden-char expansion.
export const EMAIL_SEQUENCE_PROPOSAL_STEPS_MAX_CHARS = 7500;

export function findEmailSequenceProposalStepIssue(steps: readonly EmailSequenceStepInput[]): { code: string; message: string } | null {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { code: 'SEQUENCE_STEP_ORDER_INVALID', message: 'Chuỗi email phải có ít nhất 1 bước được đánh số liên tiếp từ 1' };
  }
  const serialized = JSON.stringify(steps);
  if (serialized.length > EMAIL_SEQUENCE_PROPOSAL_STEPS_MAX_CHARS || markHiddenText(serialized).length > EMAIL_SEQUENCE_PROPOSAL_STEPS_MAX_CHARS) {
    return {
      code: 'SEQUENCE_STEPS_TOO_LARGE',
      message: 'Nội dung các bước trong đề xuất chuỗi email quá dài; hãy rút gọn xuống tối đa 7.500 ký tự để người duyệt xem đầy đủ',
    };
  }
  const seen = new Set<number>();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step || typeof step !== 'object') {
      return { code: 'SEQUENCE_STEP_ORDER_INVALID', message: 'Các bước trong chuỗi email không hợp lệ' };
    }
    if (typeof step.stepOrder !== 'number') {
      return { code: 'SEQUENCE_STEP_ORDER_INVALID', message: 'Thứ tự bước trong chuỗi email phải là số hợp lệ' };
    }
    if (seen.has(step.stepOrder)) {
      return { code: 'SEQUENCE_DUPLICATE_STEP', message: 'Thứ tự bước trong chuỗi email không được trùng nhau' };
    }
    if (step.stepOrder !== i + 1) {
      return { code: 'SEQUENCE_STEP_ORDER_INVALID', message: 'Các bước trong chuỗi email phải đánh số liên tiếp từ 1 theo đúng thứ tự' };
    }
    seen.add(step.stepOrder);
  }
  for (const step of steps) {
    if (!step || typeof step.subject !== 'string') {
      return { code: 'SEQUENCE_LINT_ERROR', message: 'Tiêu đề bước trong chuỗi email không hợp lệ' };
    }
    const issues = lintEmailCampaignContent({
      subject: step.subject.trim(),
      preheader: typeof step.preheader === 'string' ? step.preheader : '',
      blocks: Array.isArray(step.blocks) ? step.blocks : [],
      qcLabelEnabled: false,
    });
    const blocking = issues.find((issue) => issue.severity === 'error');
    if (blocking) {
      return { code: 'SEQUENCE_LINT_ERROR', message: `Bước ${step.stepOrder}: ${blocking.detail}` };
    }
  }
  return null;
}

export function assertEmailSequenceProposalStepsValid(steps: readonly EmailSequenceStepInput[]): void {
  const issue = findEmailSequenceProposalStepIssue(steps);
  if (issue) {
    throw new DomainError(issue.code, 422, issue.message);
  }
}

export function assertEmailSequenceProposalTriggerValid(
  triggerKind: EmailSequenceTriggerKind = 'topic_subscribed',
  triggerConfig?: EmailSequenceTriggerConfig | null,
): void {
  const res = normalizeEmailSequenceTriggerConfig(triggerKind, triggerConfig);
  if (!res.ok) {
    throw new DomainError('SEQUENCE_TRIGGER_CONFIG_INVALID', 422, res.message);
  }
}

export const zEmailSequenceCreateProposalPayload = zEmailSequenceCreateCall
  .omit({ idempotencyKey: true, aiDrafted: true })
  .superRefine((val, ctx) => {
    const triggerCheck = normalizeEmailSequenceTriggerConfig(val.triggerKind, val.triggerConfig);
    if (!triggerCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['triggerConfig'],
        message: triggerCheck.message,
      });
    }
    const issue = findEmailSequenceProposalStepIssue(val.steps);
    if (issue) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps'],
        message: issue.message,
      });
    }
  });

export const emailCampaignScheduleApproved = defineCommand({
  name: 'email.campaign.schedule_approved',
  input: zApprovedCall(emailCampaignSchedule.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'email.campaign_schedule',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'email.campaign', id: input.payload.id }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    // A time the AI named that has passed by the time a person approves is not sent at once in its place (the original would take a past time as "now"): the approver is told, the proposal stays
    // pending, and rejecting it and asking again is the way. A proposal that names no time is the AI asking for the send as soon as a person approves.
    const named = input.payload.sendAt;
    if (named !== undefined && Date.parse(named) <= ctx.now.getTime()) {
      throw new DomainError('PROPOSAL_SEND_TIME_PASSED', 409, 'Thời điểm gửi mà đề xuất nêu đã qua; hãy từ chối đề xuất này và nhờ đề xuất lại với thời điểm mới');
    }
    const scheduled = await ctx.run<Record<string, unknown>>('email.campaign.schedule', input.payload);
    ctx.audit({ approved_command: 'email.campaign.schedule' });
    return scheduled;
  },
});

export const emailContactInviteApproved = defineCommand({
  name: 'email.contact.invite_approved',
  input: zApprovedCall(emailContactInvite.input),
  risk: 'R2',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: 'email.contact_invite',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'kernel.party', id: input.payload.partyId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const invited = await ctx.run<Record<string, unknown>>('email.contact.invite', input.payload);
    ctx.audit({ approved_command: 'email.contact.invite' });
    return invited;
  },
});

export const emailSequenceCreateApproved = defineCommand({
  name: 'email.sequence.create_approved',
  input: zApprovedCall(zEmailSequenceCreateProposalPayload),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'email.sequence_create',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'email.topic', id: input.payload.topicId }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    assertEmailSequenceProposalTriggerValid(input.payload.triggerKind, input.payload.triggerConfig);
    assertEmailSequenceProposalStepsValid(input.payload.steps);
    const created = await ctx.run<Record<string, unknown>>('email.sequence.create', {
      ...input.payload,
      aiDrafted: true,
    });
    ctx.audit({ approved_command: 'email.sequence.create' });
    return created;
  },
});

export const emailSequencePauseApproved = defineCommand({
  name: 'email.sequence.pause_approved',
  input: zApprovedCall(emailSequencePause.input),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'email.sequence_pause',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'email.sequence', id: input.payload.id }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const paused = await ctx.run<Record<string, unknown>>('email.sequence.pause', input.payload);
    ctx.audit({ approved_command: 'email.sequence.pause' });
    return paused;
  },
});

export const emailCampaignPauseApproved = defineCommand({
  name: 'email.campaign.pause_approved',
  input: zApprovedCall(emailCampaignPause.input),
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: 'email.campaign_pause',
  mcp: { scope: 'ludy.engage.write', mode: 'proposal' },
  target: (input) => ({ type: 'email.campaign', id: input.payload.id }),
  handler: async (ctx, input) => {
    requireApprover(ctx);
    const paused = await ctx.run<Record<string, unknown>>('email.campaign.pause', input.payload);
    ctx.audit({ approved_command: 'email.campaign.pause' });
    return paused;
  },
});

export const emailEngageProposalCommands = [
  emailCampaignScheduleApproved,
  emailContactInviteApproved,
  emailSequenceCreateApproved,
  emailSequencePauseApproved,
  emailCampaignPauseApproved,
];
