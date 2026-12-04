// SPDX-License-Identifier: AGPL-3.0-only
// Outbound 6-digit OTP email renderer for Projects Client Portals (#5894, parent #2603, ADR-0034, ADR-0062).
import { zPortalOtpMailPayload } from '@ludy/kernel-contract';

function oneLine(raw: string, max: number): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderPortalOtpMail(
  raw: unknown,
  context: {
    brand?: string;
    code: string;
  },
): { text: string; html: string } {
  const mail = zPortalOtpMailPayload.parse(raw);
  const brand = oneLine(context.brand ?? 'Ludy', 80);
  const orgName = oneLine(mail.orgName, 200);
  const portalLabel = oneLine(mail.portalLabel, 120);
  const code = oneLine(context.code, 12);
  const isEn = mail.lang === 'en';

  if (isEn) {
    const text = [
      `Your verification code for client portal ${portalLabel} (${orgName})`,
      '',
      `Verification code: ${code}`,
      '',
      'This code expires in 10 minutes. Enter it on the client portal page to open deliverables and updates.',
      'If you did not request this code, you can safely ignore this email.',
      '',
      brand,
    ].join('\n');

    const html = `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Verification code</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Enter this 6-digit code to open client portal <strong>${escapeHtml(portalLabel)}</strong> (${escapeHtml(orgName)}):</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">The code expires in 10 minutes. If you did not request this code, please ignore this email.</p>
  </div>
</body></html>`;
    return { text, html };
  }

  const text = [
    `Mã xác thực cổng khách hàng ${portalLabel} (${orgName})`,
    '',
    `Mã xác thực 6 chữ số: ${code}`,
    '',
    'Mã có hiệu lực trong 10 phút. Vui lòng nhập mã này để xem tiến độ công việc và cập nhật dự án.',
    'Nếu bạn không yêu cầu mã này, bạn có thể bỏ qua email này.',
    '',
    brand,
  ].join('\n');

  const html = `<!doctype html><html lang="vi"><body style="margin:0;padding:24px;background:#f8fafc;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:28px">
    <p style="margin:0 0 8px;font-size:12px;font-weight:600;color:#64748b;text-transform:uppercase">${escapeHtml(brand)}</p>
    <h1 style="margin:0 0 12px;font-size:20px;color:#0f172a">Mã xác thực cổng khách hàng</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Nhập mã 6 chữ số dưới đây để mở cổng khách hàng <strong>${escapeHtml(portalLabel)}</strong> (${escapeHtml(orgName)}):</p>
    <div style="margin:0 0 18px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:28px;font-weight:700;letter-spacing:6px;color:#0f172a">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#64748b">Mã có hiệu lực trong 10 phút. Nếu bạn không thực hiện yêu cầu này, bạn có thể bỏ qua email.</p>
  </div>
</body></html>`;
  return { text, html };
}
