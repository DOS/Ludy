// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12C (#6672, S12-3): Candidate recruiting email renderer & URL builder via Email E1-E4.
import {
  HR_CANDIDATE_EMAIL_SOURCE,
  HR_CANDIDATE_EMAIL_TEMPLATE,
  HR_INTERVIEW_BOOKING_PAGE_PATH,
  HR_INTERVIEW_BOOKING_TOKEN_PATTERN,
  zHrCandidateEmailPayload,
} from '@ludy/kernel-contract';

export { HR_CANDIDATE_EMAIL_SOURCE, HR_CANDIDATE_EMAIL_TEMPLATE };

const oneLine = (text: string, max = 200): string =>
  text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u2013\u2014]/gu, '-')
    .trim()
    .slice(0, max);

const sanitizeBody = (text: string, max = 8000): string =>
  text
    .replace(/\r\n/g, '\n')
    .replace(/[\u2013\u2014]/gu, '-')
    .trim()
    .slice(0, max);

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string);

export interface RenderedCandidateRecruitingMail {
  subject: string;
  text: string;
  html: string;
}

export function extractVerifiedBookingPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let pathWithHash = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      pathWithHash = `${parsed.pathname}${parsed.hash}`;
    } catch {
      return null;
    }
  }
  const prefix = `${HR_INTERVIEW_BOOKING_PAGE_PATH}#`;
  if (!pathWithHash.startsWith(prefix)) return null;
  const token = pathWithHash.slice(prefix.length);
  if (!HR_INTERVIEW_BOOKING_TOKEN_PATTERN.test(token)) return null;
  return `${prefix}${token}`;
}

export function resolveCandidateEmailPublicLink(publicUrl: string, bookingPath: string): string {
  const parsed = new URL(publicUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_PUBLIC_URL');
  }
  if (!bookingPath.startsWith('/-/interview#') && !bookingPath.startsWith('/careers/')) {
    throw new Error('INVALID_BOOKING_PATH');
  }
  return `${parsed.origin}${bookingPath}`;
}

export function renderCandidateRecruitingMail(
  raw: unknown,
  context: { publicUrl: string; brand?: string },
): RenderedCandidateRecruitingMail {
  const mail = zHrCandidateEmailPayload.parse(raw);
  const org = oneLine(mail.orgName, 200) || 'Doanh nghiệp';
  const brand = oneLine(context.brand ?? 'Ludy', 80) || 'Ludy';
  const subject = oneLine(mail.subject, 200);
  const fullLink = mail.bookingPath
    ? resolveCandidateEmailPublicLink(context.publicUrl, mail.bookingPath)
    : null;

  const rawBody = sanitizeBody(mail.body, 8000);
  let bodyWithLink = rawBody;
  if (fullLink) {
    if (bodyWithLink.includes('{{booking_link}}')) {
      bodyWithLink = bodyWithLink.replaceAll('{{booking_link}}', fullLink);
    } else if (!bodyWithLink.includes(fullLink)) {
      const linkPrefix =
        mail.lang === 'en'
          ? 'Self-schedule / details link:'
          : 'Liên kết chọn lịch / thông tin vị trí:';
      bodyWithLink = `${bodyWithLink}\n\n${linkPrefix} ${fullLink}`;
    }
  } else {
    bodyWithLink = bodyWithLink.replaceAll('{{booking_link}}', '').replace(/\n{3,}/g, '\n\n').trim();
  }

  const footer =
    mail.lang === 'en'
      ? `Sent via ${brand} on behalf of ${org}.`
      : `Thư này được gửi qua ${brand} thay mặt ${org}.`;

  const text = [bodyWithLink, '', footer].join('\n');

  const paragraphs = bodyWithLink
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 12px;white-space:pre-line">${escapeHtml(p)}</p>`)
    .join('\n');

  const ctaLabel =
    mail.lang === 'en'
      ? mail.bookingPath?.startsWith('/-/interview#')
        ? 'Choose your interview slot'
        : 'View role details'
      : mail.bookingPath?.startsWith('/-/interview#')
        ? 'Chọn khung giờ phỏng vấn'
        : 'Xem thông tin tuyển dụng';

  const ctaHtml = fullLink
    ? `<p style="margin:16px 0"><a href="${escapeHtml(fullLink)}" style="display:inline-block;padding:10px 16px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px">${escapeHtml(ctaLabel)}</a></p>`
    : '';

  const html = `<!doctype html>
<html lang="${mail.lang}"><body style="font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#18181b;line-height:1.5">
${paragraphs}
${ctaHtml}
<p style="margin:16px 0 0;font-size:12px;color:#71717a">${escapeHtml(footer)}</p>
</body></html>`;

  return { subject, text, html };
}
