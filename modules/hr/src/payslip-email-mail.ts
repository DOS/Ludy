// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10A (#2539 S10-1): link-only PDPL-safe payslip & 03/TNCN email renderer.
// Strict Decree 13/2023 / Law 91/2025 rule: never emit salary, net pay, gross pay, PIT, BHXH, or bank numbers
// in email subject, body, headers, or attachments; only company/period label and an authenticated /hr/my link.
import { z } from 'zod';
import {
  HR_PAYSLIP_EMAIL_NOTICE_KINDS,
  HR_PAYSLIP_EMAIL_SOURCE,
  HR_PAYSLIP_EMAIL_TEMPLATE,
  zId,
  type HrPayslipEmailNoticeKind,
} from '@ludy/kernel-contract';

export { HR_PAYSLIP_EMAIL_SOURCE, HR_PAYSLIP_EMAIL_TEMPLATE };

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

const oneLine = (text: string, max = 200): string =>
  text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u2013\u2014]/gu, '-')
    .trim()
    .slice(0, max);

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

export const zHrPayslipEmailPayload = z.strictObject({
  orgSlug: z.string().regex(SLUG_RE),
  orgName: z.string().trim().min(1).max(200),
  month: z.string().regex(MONTH_RE),
  runId: zId,
  noticeKind: z.enum(HR_PAYSLIP_EMAIL_NOTICE_KINDS).default('payslip'),
});
export type HrPayslipEmailPayload = z.infer<typeof zHrPayslipEmailPayload>;

export interface RenderedPayslipMail {
  subject: string;
  text: string;
  html: string;
}

export function payslipNotificationSubject(input: {
  orgName: string;
  month: string;
  noticeKind: HrPayslipEmailNoticeKind;
}): string {
  const org = oneLine(input.orgName, 120) || 'Doanh nghiệp';
  const month = oneLine(input.month, 10);
  if (input.noticeKind === 'tax_03_tncn') {
    return oneLine(`[${org}] Thông báo chứng từ khấu trừ thuế 03/TNCN kỳ ${month}`, 200);
  }
  return oneLine(`[${org}] Thông báo phiếu lương kỳ ${month}`, 200);
}

export function payslipSelfPortalUrl(publicUrl: string, orgSlug: string, runId: string): string {
  const trimmed = publicUrl.trim().replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_PUBLIC_URL');
  }
  return `${parsed.origin}/o/${encodeURIComponent(orgSlug)}/hr/my?runId=${encodeURIComponent(runId)}`;
}

export function renderPayslipNotificationMail(
  raw: unknown,
  context: { publicUrl: string; brand?: string },
): RenderedPayslipMail {
  const mail = zHrPayslipEmailPayload.parse(raw);
  const org = oneLine(mail.orgName, 200) || 'Doanh nghiệp';
  const brand = oneLine(context.brand ?? 'Ludy', 80) || 'Ludy';
  const url = payslipSelfPortalUrl(context.publicUrl, mail.orgSlug, mail.runId);
  const subject = payslipNotificationSubject({
    orgName: org,
    month: mail.month,
    noticeKind: mail.noticeKind,
  });

  const lead =
    mail.noticeKind === 'tax_03_tncn'
      ? `Chứng từ khấu trừ thuế TNCN (mẫu 03/TNCN) kỳ ${mail.month} của ${org} đã sẵn sàng trên ${brand}.`
      : `Phiếu lương kỳ ${mail.month} của ${org} đã sẵn sàng trên ${brand}.`;
  const cta =
    mail.noticeKind === 'tax_03_tncn'
      ? 'Mở cổng nhân viên để xem thông tin thuế TNCN'
      : 'Đăng nhập để xem phiếu lương của bạn';
  const privacyNote =
    'Vì lý do bảo mật dữ liệu cá nhân, email này không đính kèm và không hiển thị số tiền lương, thuế, bảo hiểm hay tài khoản ngân hàng.';

  const text = [
    lead,
    '',
    `${cta}: ${url}`,
    '',
    privacyNote,
    `Thư này được gửi tự động từ ${brand} cho nhân sự của ${org}.`,
  ].join('\n');

  const html = `<!doctype html>
<html lang="vi"><body style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#18181b;line-height:1.5">
<p style="margin:0 0 12px">${escapeHtml(lead)}</p>
<p style="margin:16px 0"><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 16px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(cta)}</a></p>
<p style="margin:0 0 8px;font-size:13px;color:#52525b">${escapeHtml(privacyNote)}</p>
<p style="margin:0;font-size:12px;color:#71717a">Thư này được gửi từ ${escapeHtml(brand)} cho nhân sự của ${escapeHtml(org)}.</p>
</body></html>`;

  return { subject, text, html };
}

export function maskRecipientEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.indexOf('@');
  if (at <= 0) return '***';
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}
