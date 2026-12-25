// SPDX-License-Identifier: AGPL-3.0-only
// Mail template renderer for 1-to-1 customer birthday perks and consumable reorder reminders (#12846, Wave I2).
// Escapes all text cleanly; carries zero raw HTML and zero capability tokens.
import { z } from 'zod';
import { LIFECYCLE_REMINDER_MAIL_TEMPLATE } from '@ludy/mod-crm';
import type { MailTemplate } from './mail-queue.ts';

export { LIFECYCLE_REMINDER_MAIL_TEMPLATE };

const zLifecycleReminderMailPayload = z.object({
  kind: z.enum(['birthday', 'reorder']),
  cycleKey: z.string(),
  body: z.string(),
  promoCode: z.string().nullable().optional(),
  checkoutPath: z.string().nullable().optional(),
  locale: z.enum(['vi', 'en']).default('vi'),
});

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

export const lifecycleReminderMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const data = zLifecycleReminderMailPayload.parse(input.payload);
    const brand = input.brand ?? 'Ludy';
    const footer =
      data.locale === 'en'
        ? `Sent via ${brand}. Reply directly to this email if you need any help.`
        : `Thư này được gửi qua ${brand}. Bạn có thể trả lời trực tiếp email này nếu cần hỗ trợ.`;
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
