// SPDX-License-Identifier: AGPL-3.0-only
// Worker MailTemplate adapter for multi-branch Customer Journey email action nodes (#13110).
// Renders the approved email action node through `email.journey.render_context` with Decree 91/2020 [QC] label,
// advertiser identification, and RFC 8058 VI/EN opt-out footer.
import type { CampaignRenderContextResult } from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_JOURNEY_TEMPLATE = 'email.journey';

export const emailJourneyMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query) return null;
    const journeyId = typeof input.payload.journeyId === 'string' ? input.payload.journeyId : undefined;
    const enrollmentId = typeof input.payload.enrollmentId === 'string' ? input.payload.enrollmentId : undefined;
    const nodeId = typeof input.payload.nodeId === 'string' ? input.payload.nodeId : undefined;
    const contactPointId = typeof input.payload.contactPointId === 'string' ? input.payload.contactPointId : undefined;
    const topicId = typeof input.payload.topicId === 'string' ? input.payload.topicId : undefined;
    const contentHash = typeof input.payload.contentHash === 'string' ? input.payload.contentHash : undefined;
    if (!journeyId || !nodeId || !contactPointId || !topicId || !contentHash) return null;

    const rendered = await input.query<CampaignRenderContextResult>('email.journey.render_context', {
      journeyId,
      ...(enrollmentId ? { enrollmentId } : {}),
      nodeId,
      contactPointId,
      topicId,
      contentHash,
      brandName: input.brand,
      publicUrl: input.publicUrl,
      unsubscribeUrl: input.unsubscribeUrl ?? null,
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
      ...(rendered.listId ? { listId: rendered.listId } : {}),
      ...(rendered.feedbackId ? { feedbackId: rendered.feedbackId } : {}),
      ...(rendered.senderDomainId ? { senderDomainId: rendered.senderDomainId } : {}),
      ...(rendered.dkimSelector ? { dkimSelector: rendered.dkimSelector } : {}),
    };
  },
};
