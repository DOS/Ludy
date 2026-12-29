// SPDX-License-Identifier: AGPL-3.0-only
// Mail templates for Email E7 marketing campaigns and member-only test sends (#544)
// with opt-in E8 campaign click tracking link rewriting (#545).
import type { CampaignRenderContextResult } from '@ludy/mod-email';
import { rewriteCampaignClickHtmlLinks, rewriteCampaignClickTextLinks } from './email-click.ts';
import { appendCampaignOpenPixelHtml } from './email-open.ts';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_CAMPAIGN_TEMPLATE = 'email.campaign';
export const EMAIL_CAMPAIGN_TEST_TEMPLATE = 'email.campaign_test';

export const emailCampaignMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query || !input.sourceId) return null;
    const contactPointId = typeof input.payload.contactPointId === 'string' ? input.payload.contactPointId : undefined;
    const topicId = typeof input.payload.topicId === 'string' ? input.payload.topicId : undefined;
    const campaignRevision =
      typeof input.payload.campaignRevision === 'number' &&
      Number.isInteger(input.payload.campaignRevision) &&
      input.payload.campaignRevision > 0
        ? input.payload.campaignRevision
        : undefined;
    const clickTrackingSnapshot =
      typeof input.payload.clickTrackingEnabled === 'boolean' ? input.payload.clickTrackingEnabled : undefined;
    const openTrackingSnapshot =
      typeof input.payload.openTrackingEnabled === 'boolean' ? input.payload.openTrackingEnabled : undefined;
    const abVariant =
      input.payload.abVariant === 'A' || input.payload.abVariant === 'B' || input.payload.abVariant === 'winner'
        ? input.payload.abVariant
        : undefined;
    const rendered = await input.query<CampaignRenderContextResult>('email.campaign.render_context', {
      campaignId: input.sourceId,
      ...(contactPointId ? { contactPointId } : {}),
      ...(topicId ? { topicId } : {}),
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(clickTrackingSnapshot !== undefined ? { clickTrackingSnapshot } : {}),
      ...(openTrackingSnapshot !== undefined ? { openTrackingSnapshot } : {}),
      ...(abVariant !== undefined ? { abVariant } : {}),
      brandName: input.brand,
      publicUrl: input.publicUrl,
      unsubscribeUrl: input.unsubscribeUrl ?? null,
    });
    if (!rendered.sendable) return null;

    let html = rendered.html;
    let text = rendered.text;
    if (rendered.clickTrackingEnabled && rendered.clickLinks && rendered.clickLinks.length > 0 && input.campaignClickUrl) {
      const urlByTarget = new Map<string, string>();
      for (const link of rendered.clickLinks) {
        const signed = input.campaignClickUrl({
          campaignId: input.sourceId,
          linkId: link.id,
          urlHash: link.urlSha256,
        });
        if (signed) {
          urlByTarget.set(link.targetUrl, signed);
        }
      }
      if (urlByTarget.size > 0) {
        const resolveClickUrl = (targetUrl: string) => urlByTarget.get(targetUrl) ?? null;
        html = rewriteCampaignClickHtmlLinks(html, {
          unsubscribeUrl: input.unsubscribeUrl,
          resolveClickUrl,
        });
        text = rewriteCampaignClickTextLinks(text, {
          unsubscribeUrl: input.unsubscribeUrl,
          resolveClickUrl,
        });
      }
    }
    if (rendered.openTrackingEnabled && input.campaignOpenUrl) {
      const effectiveRevision = rendered.campaignRevision ?? campaignRevision ?? 1;
      const openPixelUrl = input.campaignOpenUrl({
        campaignId: input.sourceId,
        revision: effectiveRevision,
      });
      if (openPixelUrl) {
        html = appendCampaignOpenPixelHtml(html, openPixelUrl);
      }
    }

    const replyTo = rendered.replyTo ?? input.conversationAddress ?? undefined;
    return {
      subject: rendered.subject,
      text,
      html,
      fromName: rendered.fromName,
      fromAddress: rendered.fromAddress,
      ...(replyTo ? { replyTo } : {}),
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
    const campaignRevision =
      typeof input.payload.campaignRevision === 'number' &&
      Number.isInteger(input.payload.campaignRevision) &&
      input.payload.campaignRevision > 0
        ? input.payload.campaignRevision
        : undefined;
    const expectedContentHash =
      typeof input.payload.contentHash === 'string' && /^[0-9a-f]{64}$/.test(input.payload.contentHash)
        ? input.payload.contentHash
        : undefined;
    const isExternalTest = input.payload.isExternalTest === true;
    const testReplyTo = typeof input.payload.testReplyTo === 'string' ? input.payload.testReplyTo : undefined;
    const abVariant = input.payload.abVariant === 'A' || input.payload.abVariant === 'B' ? input.payload.abVariant : undefined;
    if (!campaignId || !testRecipientEmail) return null;

    const rendered = await input.query<CampaignRenderContextResult>('email.campaign.render_context', {
      campaignId,
      ...(campaignRevision !== undefined ? { campaignRevision } : {}),
      ...(expectedContentHash !== undefined ? { expectedContentHash } : {}),
      ...(isExternalTest ? { isExternalTest: true } : {}),
      ...(testReplyTo ? { testReplyTo } : {}),
      ...(testRecipientName ? { testRecipientName } : {}),
      testRecipientEmail,
      ...(abVariant ? { abVariant } : {}),
      brandName: input.brand,
      publicUrl: input.publicUrl,
      unsubscribeUrl: null,
    });
    if (!rendered.sendable) return null;
    const replyTo = rendered.replyTo ?? input.conversationAddress ?? undefined;
    return {
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      fromName: rendered.fromName,
      fromAddress: rendered.fromAddress,
      ...(replyTo ? { replyTo } : {}),
      ...(rendered.senderDomainId ? { senderDomainId: rendered.senderDomainId } : {}),
      ...(rendered.dkimSelector ? { dkimSelector: rendered.dkimSelector } : {}),
    };
  },
};
