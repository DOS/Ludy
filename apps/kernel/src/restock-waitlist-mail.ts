// SPDX-License-Identifier: AGPL-3.0-only
// Mail template renderer for grounded mini-catalog restock waitlist back-in-stock notices (#12849, Wave I5).
// Escapes all text cleanly; carries zero raw HTML and zero capability tokens.
import { z } from 'zod';
import { RESTOCK_WAITLIST_MAIL_TEMPLATE } from '@ludy/mod-crm';
import type { MailTemplate } from './mail-queue.ts';

export { RESTOCK_WAITLIST_MAIL_TEMPLATE };

const zRestockWaitlistMailPayload = z.object({
  waitlistId: z.string(),
  pageId: z.string(),
  catalogItemId: z.string(),
  orgName: z.string(),
  itemTitle: z.string(),
  effectivePrice: z.string().nullable(),
  currency: z.string().nullable(),
  pageSlug: z.string().nullable(),
  bodyText: z.string(),
  locale: z.enum(['vi', 'en']).default('vi'),
});

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

const buildPublicCatalogUrl = (
  publicUrl: string,
  apiPublicUrl: string | undefined,
  pageSlug: string | null,
): string | null => {
  if (!pageSlug) return null;
  const rawOrigin = (apiPublicUrl || publicUrl || '').trim().replace(/\/+$/, '');
  if (!rawOrigin || !/^https?:\/\//i.test(rawOrigin)) return null;
  return `${rawOrigin}/p/${encodeURIComponent(pageSlug)}`;
};

export const restockWaitlistMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    const data = zRestockWaitlistMailPayload.parse(input.payload);
    const brand = input.brand ?? 'Ludy';
    const orderUrl = buildPublicCatalogUrl(input.publicUrl, input.apiPublicUrl, data.pageSlug);
    const orderLabel =
      data.locale === 'en' ? 'View item and place your order' : 'Xem sản phẩm và đặt hàng ngay';
    const orderTextLine = orderUrl ? `${orderLabel}: ${orderUrl}` : null;
    const orderHtmlBlock = orderUrl
      ? `<p style="margin:16px 0"><a href="${escapeHtml(orderUrl)}" style="display:inline-block;padding:10px 16px;background:#1f2328;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">${escapeHtml(orderLabel)}</a></p>
<p style="font-size:13px;color:#57606a;word-break:break-all">${escapeHtml(orderUrl)}</p>`
      : '';
    const footer =
      data.locale === 'en'
        ? `Sent via ${brand} on behalf of ${data.orgName}. Reply to this email to reach the team.`
        : `Thư này được gửi qua ${brand} thay mặt ${data.orgName}. Bạn có thể trả lời trực tiếp email này.`;
    const text = [data.bodyText, ...(orderTextLine ? ['', orderTextLine] : []), '', footer].join('\n');
    const html = `<!doctype html>
<html lang="${data.locale}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${paragraphs(data.bodyText)}
${orderHtmlBlock}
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
