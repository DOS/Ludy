// SPDX-License-Identifier: AGPL-3.0-only
// Mail template renderer for grounded group session waitlist seat-opening offers (#12628, Wave H2).
// Escapes all text cleanly; carries zero raw HTML and zero capability tokens.
import { z } from 'zod';
import { GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE } from '@ludy/mod-crm';
import type { MailTemplate } from './mail-queue.ts';

export { GROUP_SESSION_WAITLIST_OFFER_MAIL_TEMPLATE };

const zGroupSessionWaitlistOfferMailPayload = z.object({
  sessionId: z.string(),
  registrationId: z.string(),
  sessionTitle: z.string(),
  startsAt: z.string(),
  locationText: z.string().nullable().optional(),
  remainingSeats: z.number().int().min(0),
  maxAttendees: z.number().int().min(1),
  orgName: z.string(),
  body: z.string(),
  locale: z.enum(['vi', 'en']).default('vi'),
});

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

export const groupSessionWaitlistOfferMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const data = zGroupSessionWaitlistOfferMailPayload.parse(input.payload);
    const brand = input.brand ?? 'Ludy';
    const replyTo = input.conversationAddress ?? null;
    const footer =
      data.locale === 'en'
        ? replyTo
          ? `Sent via ${brand} on behalf of ${data.orgName}. Reply to this email to confirm your spot.`
          : `Sent via ${brand} on behalf of ${data.orgName}. Please contact ${data.orgName} to confirm your spot.`
        : replyTo
          ? `Thư này được gửi qua ${brand} thay mặt ${data.orgName}. Anh/chị có thể trả lời trực tiếp email này để xác nhận giữ chỗ.`
          : `Thư này được gửi qua ${brand} thay mặt ${data.orgName}. Anh/chị vui lòng liên hệ trực tiếp ${data.orgName} để xác nhận giữ chỗ.`;
    const text = [data.body, '', footer].join('\n');
    const html = `<!doctype html>
<html lang="${data.locale}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${paragraphs(data.body)}
<p style="font-size:13px;color:#57606a">${escapeHtml(footer)}</p>
</body></html>`;
    return {
      subject: input.subject,
      text,
      html,
      ...(replyTo ? { replyTo } : {}),
    };
  },
};
