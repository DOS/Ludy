// SPDX-License-Identifier: AGPL-3.0-only
// Mail template renderer for grounded digital gift card & store credit expiry reminders (#12629, Wave H3).
// Escapes all text cleanly; carries zero raw HTML and zero capability tokens.
import { z } from 'zod';
import { GIFT_CARD_EXPIRY_MAIL_TEMPLATE } from '@ludy/mod-crm';
import type { MailTemplate } from './mail-queue.ts';

export { GIFT_CARD_EXPIRY_MAIL_TEMPLATE };

const zGiftCardExpiryMailPayload = z.object({
  giftCardId: z.string(),
  kind: z.enum(['gift_card', 'store_credit']),
  code: z.string(),
  orgName: z.string(),
  balanceAmount: z.string(),
  currency: z.string(),
  expiresAt: z.string().nullable(),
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

export const giftCardExpiryMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const data = zGiftCardExpiryMailPayload.parse(input.payload);
    const brand = input.brand ?? 'Ludy';
    const footer =
      data.locale === 'en'
        ? `Sent via ${brand} on behalf of ${data.orgName}. Reply to this email to reach the team.`
        : `Thư này được gửi qua ${brand} thay mặt ${data.orgName}. Bạn có thể trả lời trực tiếp email này.`;
    const text = [data.body, '', footer].join('\n');
    const html = `<!doctype html>
<html lang="${data.locale}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${paragraphs(data.body)}
<p style="font-size:13px;color:#57606a">${escapeHtml(footer)}</p>
</body></html>`;
    const replyTo = input.conversationAddress ?? null;
    return {
      subject: input.subject,
      text,
      html,
      ...(replyTo ? { replyTo } : {}),
    };
  },
};
