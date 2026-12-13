// SPDX-License-Identifier: AGPL-3.0-only
// The proposal-only twin of the one Email command an AI coworker may ask for beyond a draft (#6441, epic #3857, E4 #3863; ADR-0051 decision 10, owner decision 2026-11-19, "Cho làm, việc lớn chờ duyệt"):
// sending a campaign now or at a time. A grant that holds `ludy.engage.write` calls `email.campaign.schedule_approved`; the call never runs, it leaves a pending proposal (tainted) that an owner or an
// admin approves in Ludy, and the approval runs `email.campaign.schedule` as that person. Every check of the original therefore runs then, on what stands then: a campaign a person has not approved at
// its current revision, the paused guard, the four-eyes rule, a sender domain that is not verified, the lint of the content and the limit of 90 days. The mails themselves leave later, one by one, under
// the consent, the 3-mails-in-24-hours rule and the daily cap (`email.campaign.dispatch`), which an approval does not touch. The payload is the original's own strict input.
import { zApprovedCall } from '@ludy/kernel-contract';
import { requireApprover } from '@ludy/kernel';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { emailCampaignSchedule } from './campaigns.ts';
import { emailContactInvite } from './consent.ts';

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

export const emailEngageProposalCommands = [emailCampaignScheduleApproved, emailContactInviteApproved];
