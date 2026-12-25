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
  checkoutUrl: z.string().url().nullable().optional(),
  contactPointId: z.string().uuid().optional(),
  topicId: z.string().uuid().optional(),
  locale: z.enum(['vi', 'en']).default('vi'),
});

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

const safeHttpUrl = (value: string | null | undefined): string | null => {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  } catch {
    return null;
  }
  return null;
};

export const lifecycleReminderMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const data = zLifecycleReminderMailPayload.parse(input.payload);
    // Marketing lifecycle mail must carry a signed RFC 8058 one-click unsubscribe URL.
    const unsubscribeUrl = safeHttpUrl(input.unsubscribeUrl);
    if (!unsubscribeUrl) return null;
    const brand = input.brand ?? 'Ludy';
    const checkoutUrl = safeHttpUrl(data.checkoutUrl);
    const ctaLabel =
      data.locale === 'en'
        ? data.kind === 'birthday'
          ? 'Claim your birthday perk'
          : 'Reorder now'
        : data.kind === 'birthday'
          ? 'Đặt hàng với ưu đãi sinh nhật'
          : 'Đặt mua lại ngay';
    const promoCode = data.promoCode?.trim() || null;
    const promoLabel =
      data.locale === 'en'
        ? 'Your personal single-use voucher code (share with our team when ordering)'
        : 'Mã ưu đãi dùng 1 lần dành riêng cho bạn (gửi mã cho nhân viên khi đặt hàng)';
    const includePromoBlock = promoCode !== null && !data.body.includes(promoCode);
    const unsubLabel =
      data.locale === 'en' ? 'Unsubscribe from promotional emails' : 'Hủy đăng ký nhận email ưu đãi';
    const footer =
      data.locale === 'en'
        ? `Sent via ${brand}. Reply directly to this email if you need any help.`
        : `Thư này được gửi qua ${brand}. Bạn có thể trả lời trực tiếp email này nếu cần hỗ trợ.`;
    const text = [
      data.body,
      ...(includePromoBlock ? ['', `${promoLabel}: ${promoCode}`] : []),
      ...(checkoutUrl && !data.body.includes(checkoutUrl) ? ['', `${ctaLabel}: ${checkoutUrl}`] : []),
      '',
      footer,
      `${unsubLabel}: ${unsubscribeUrl}`,
    ].join('\n');
    const promoHtml = includePromoBlock
      ? `<p style="margin:14px 0;padding:10px 14px;background:#f3f4f6;border-radius:6px"><strong>${escapeHtml(promoLabel)}:</strong> <code style="font-size:15px">${escapeHtml(promoCode)}</code></p>`
      : '';
    const ctaHtml = checkoutUrl
      ? `<p style="margin:16px 0"><a href="${escapeHtml(checkoutUrl)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">${escapeHtml(ctaLabel)}</a></p>`
      : '';
    const unsubHtml = `<p style="font-size:12px;color:#57606a;margin-top:8px"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#57606a">${escapeHtml(unsubLabel)}</a></p>`;
    const html = `<!doctype html>
<html lang="${data.locale}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${paragraphs(data.body)}
${promoHtml}
${ctaHtml}
<p style="font-size:13px;color:#57606a">${escapeHtml(footer)}</p>
${unsubHtml}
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
