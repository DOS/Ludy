// SPDX-License-Identifier: AGPL-3.0-only
// Worker MailTemplate adapter for per-topic optional welcome email (#8187, email plan section 3.6).
// Renders the immutable published campaign template version through `email.welcome.render_context`
// with Decree 91/2020 [QC] label, advertiser identification, and VI/EN opt-out footer.
import type { CampaignRenderContextResult } from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_WELCOME_TEMPLATE = 'email.welcome';

export const emailWelcomeMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.query) return null;
    const contactPointId = typeof input.payload.contactPointId === 'string' ? input.payload.contactPointId : undefined;
    const topicId = typeof input.payload.topicId === 'string' ? input.payload.topicId : undefined;
    const templateId = typeof input.payload.templateId === 'string' ? input.payload.templateId : undefined;
    const templateVersion =
      typeof input.payload.templateVersion === 'number' &&
      Number.isInteger(input.payload.templateVersion) &&
      input.payload.templateVersion > 0
        ? input.payload.templateVersion
        : undefined;
    if (!contactPointId || !topicId || !templateId || templateVersion === undefined) return null;

    const rendered = await input.query<CampaignRenderContextResult>('email.welcome.render_context', {
      contactPointId,
      topicId,
      templateId,
      templateVersion,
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
