// SPDX-License-Identifier: AGPL-3.0-only
// Mail template renderer for grounded monthly CTV / KOC affiliate commission statements (#12847, Wave I3).
// Escapes all text cleanly; carries zero raw HTML and zero capability tokens.
import { z } from 'zod';
import { AFFILIATE_SETTLEMENT_MAIL_TEMPLATE } from '@ludy/mod-crm';
import type { MailTemplate } from './mail-queue.ts';

export { AFFILIATE_SETTLEMENT_MAIL_TEMPLATE };

const zAffiliateSettlementMailPayload = z.object({
  orgName: z.string(),
  partnerName: z.string(),
  partnerCode: z.string(),
  statementMonth: z.string(),
  orderCount: z.number().int().min(0),
  accruedVnd: z.string(),
  clawbackVnd: z.string(),
  netPayableVnd: z.string(),
  settled: z.boolean(),
  payoutRef: z.string().nullable(),
  locale: z.enum(['vi', 'en']).default('vi'),
  subject: z.string().optional(),
  body: z.string(),
});

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

const paragraphs = (value: string): string =>
  value
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');

export const affiliateSettlementMailTemplate: MailTemplate = {
  async render(input) {
    const data = zAffiliateSettlementMailPayload.parse(input.payload);
    const subject = (input.subject ?? data.subject ?? '').trim();
    if (!subject) return null;
    const brand = input.brand ?? 'Ludy';
    const footer =
      data.locale === 'en'
        ? `Sent via ${brand} on behalf of ${data.orgName}. Reply to this email to reach the team.`
        : `Thư này được gửi qua ${brand} thay mặt ${data.orgName}. Anh/chị có thể trả lời trực tiếp email này.`;
    const text = [data.body, '', footer].join('\n');
    const html = `<!doctype html>
<html lang="${data.locale}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
${paragraphs(data.body)}
<p style="font-size:13px;color:#57606a">${escapeHtml(footer)}</p>
</body></html>`;
    const replyTo = input.conversationAddress ?? null;
    return {
      subject,
      text,
      html,
      ...(replyTo ? { replyTo } : {}),
    };
  },
};
