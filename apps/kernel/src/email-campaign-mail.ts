// SPDX-License-Identifier: AGPL-3.0-only
// Mail templates for Email E7 marketing campaigns and member-only test sends (#544).
import type { CampaignRenderContextResult } from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_CAMPAIGN_TEMPLATE = 'email.campaign';
export const EMAIL_CAMPAIGN_TEST_TEMPLATE = 'email.campaign_test';

export const emailCampaignMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query || !input.sourceId) return null;
    const contactPointId = typeof input.payload.contactPointId === 'string' ? input.payload.contactPointId : undefined;
    const topicId = typeof input.payload.topicId === 'string' ? input.payload.topicId : undefined;
    const rendered = await input.query<CampaignRenderContextResult>('email.campaign.render_context', {
      campaignId: input.sourceId,
      ...(contactPointId ? { contactPointId } : {}),
      ...(topicId ? { topicId } : {}),
      brandName: input.brand,
      publicUrl: input.publicUrl,
      unsubscribeUrl: input.unsubscribeUrl ?? null,
    });
    if (!rendered.sendable) return null;
    return {
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      fromName: rendered.fromName,
      fromAddress: rendered.fromAddress,
      ...(rendered.replyTo ? { replyTo: rendered.replyTo } : {}),
      ...(rendered.listId ? { listId: rendered.listId } : {}),
      ...(rendered.feedbackId ? { feedbackId: rendered.feedbackId } : {}),
      ...(rendered.senderDomainId ? { senderDomainId: rendered.senderDomainId } : {}),
      ...(rendered.dkimSelector ? { dkimSelector: rendered.dkimSelector } : {}),
    };
  },
};

export const emailCampaignTestMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query) return null;
    const campaignId =
      typeof input.payload.campaignId === 'string'
        ? input.payload.campaignId
        : (input.sourceId ?? '');
    const testRecipientName = typeof input.payload.recipientName === 'string' ? input.payload.recipientName : undefined;
    const testRecipientEmail = typeof input.payload.recipientEmail === 'string' ? input.payload.recipientEmail : undefined;
    if (!campaignId || !testRecipientEmail) return null;

    const rendered = await input.query<CampaignRenderContextResult>('email.campaign.render_context', {
      campaignId,
      ...(testRecipientName ? { testRecipientName } : {}),
      testRecipientEmail,
      brandName: input.brand,
      publicUrl: input.publicUrl,
      unsubscribeUrl: null,
    });
    if (!rendered.sendable) return null;
    return {
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      fromName: rendered.fromName,
      fromAddress: rendered.fromAddress,
      ...(rendered.replyTo ? { replyTo: rendered.replyTo } : {}),
      ...(rendered.senderDomainId ? { senderDomainId: rendered.senderDomainId } : {}),
      ...(rendered.dkimSelector ? { dkimSelector: rendered.dkimSelector } : {}),
    };
  },
};
