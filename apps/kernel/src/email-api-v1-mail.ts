// SPDX-License-Identifier: AGPL-3.0-only
// Worker MailTemplate adapter for External Email API v1 transactional sends (#10368).
// Renders structured blocks stored in mail_message.payload deterministically at send time
// via renderEmailTemplate() (zero raw HTML stored or rendered; HTML-escaped & URL-validated).
import { zEmailBlocks, zEmailTemplateLocale, type EmailBlock, type EmailTemplateLocale } from '@ludy/kernel-contract';
import { cleanHeaderText, renderEmailTemplate } from '@ludy/mod-email';
import type { MailTemplate } from './mail-queue.ts';

export const EMAIL_API_V1_TEMPLATE = 'email.api_v1';

function optionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const emailApiV1MailTemplate: MailTemplate = {
  async render(input) {
    const rawSubject = optionalNonEmptyString(input.payload.subject) ?? optionalNonEmptyString(input.subject);
    if (!rawSubject) return null;

    const blocksParsed = zEmailBlocks.safeParse(input.payload.blocks);
    if (!blocksParsed.success) return null;
    const blocks: EmailBlock[] = blocksParsed.data;

    const localeParsed = zEmailTemplateLocale.safeParse(input.payload.locale);
    const locale: EmailTemplateLocale = localeParsed.success ? localeParsed.data : 'vi';
    const preheader = typeof input.payload.preheader === 'string' ? input.payload.preheader : '';

    const rendered = renderEmailTemplate(
      {
        kind: 'transactional',
        locale,
        subject: rawSubject,
        preheader,
        blocks,
      },
      {},
      undefined,
      { substitute: false },
    );

    const subject = cleanHeaderText(rendered.subject || rawSubject, 240);
    const fromName = optionalNonEmptyString(input.payload.fromName);
    const fromAddress = optionalNonEmptyString(input.payload.fromAddress);
    const replyTo = optionalNonEmptyString(input.payload.replyTo);
    const senderDomainId = optionalNonEmptyString(input.payload.senderDomainId);
    const dkimSelector = optionalNonEmptyString(input.payload.dkimSelector);

    return {
      subject,
      text: rendered.text,
      html: rendered.html,
      ...(fromName ? { fromName } : {}),
      ...(fromAddress ? { fromAddress } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(senderDomainId ? { senderDomainId } : {}),
      ...(dkimSelector ? { dkimSelector } : {}),
    };
  },
};
