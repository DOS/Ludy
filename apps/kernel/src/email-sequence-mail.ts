// SPDX-License-Identifier: AGPL-3.0-only
// Worker MailTemplate adapter for multi-step Email drip sequence messages (#8770).
// Renders the approved sequence step through `email.sequence.render_context` with Decree 91/2020 [QC] label,
// advertiser identification, and RFC 8058 VI/EN opt-out footer.
import type { CampaignRenderContextResult } from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_SEQUENCE_TEMPLATE = 'email.sequence';

export const emailSequenceMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query) return null;
    const sequenceId = typeof input.payload.sequenceId === 'string' ? input.payload.sequenceId : undefined;
    const stepId = typeof input.payload.stepId === 'string' ? input.payload.stepId : undefined;
    const contactPointId = typeof input.payload.contactPointId === 'string' ? input.payload.contactPointId : undefined;
    const topicId = typeof input.payload.topicId === 'string' ? input.payload.topicId : undefined;
    if (!sequenceId || !stepId || !contactPointId || !topicId) return null;

    const rendered = await input.query<CampaignRenderContextResult>('email.sequence.render_context', {
      sequenceId,
      stepId,
      contactPointId,
      topicId,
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
