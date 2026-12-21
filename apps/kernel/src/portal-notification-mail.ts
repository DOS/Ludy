// SPDX-License-Identifier: AGPL-3.0-only
// Renders transactional client portal notification emails (#11180) into escaped plain text and HTML.
// Never embeds raw portal capability tokens (ADR-0062); adds AI-draft disclosure when tainted === true.
import {
  zPortalNotificationMailPayload,
  type PortalNotificationMailPayload,
  type PortalNotificationTargetKindContract,
} from '@ludy/kernel-contract';
import type { MailTemplate, MailTemplateInput } from './mail-queue.ts';

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

function renderParagraphs(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .filter((p) => p.trim() !== '')
    .map((p) => `<p style="margin:0 0 12px;line-height:1.55">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

interface Copy {
  projectLabel: string;
  portalLabel: string;
  aiNotice: string;
  footerHint: string;
  badges: Record<PortalNotificationTargetKindContract, string>;
}

const COPY: Record<'vi' | 'en', Copy> = {
  vi: {
    projectLabel: 'Dự án',
    portalLabel: 'Cổng khách hàng',
    aiNotice: 'Lưu ý: Nội dung nhắc việc trên có sự hỗ trợ soạn thảo từ đồng nghiệp AI và đã được người phụ trách duyệt gửi.',
    footerHint: 'Vui lòng mở liên kết cổng khách hàng đã được gửi cho Quý khách trước đó để xem chi tiết và thao tác.',
    badges: {
      deliverable_approval: 'Chờ duyệt hạng mục',
      change_order: 'Phụ lục thay đổi',
      doc_request: 'Yêu cầu tài liệu',
      milestone_payment: 'Thanh toán cột mốc',
      portal_update: 'Cập nhật dự án',
    },
  },
  en: {
    projectLabel: 'Project',
    portalLabel: 'Client portal',
    aiNotice: 'Note: This message was drafted with AI coworker assistance and approved by your project contact before sending.',
    footerHint: 'Please open the client portal link previously shared with you to review details and respond.',
    badges: {
      deliverable_approval: 'Deliverable approval',
      change_order: 'Change order',
      doc_request: 'Document request',
      milestone_payment: 'Milestone payment',
      portal_update: 'Project update',
    },
  },
};

export function renderPortalNotificationMail(input: MailTemplateInput): { subject: string; text: string; html: string } {
  const data: PortalNotificationMailPayload = zPortalNotificationMailPayload.parse(input.payload);
  const rawSubject = typeof input.subject === 'string' && input.subject.trim() ? input.subject : data.subject;
  const subject = rawSubject.replace(/[\r\n\t]+/g, ' ').trim();
  if (!subject || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(subject)) {
    throw new Error('TEMPLATE_DATA: missing or invalid portal notification subject');
  }

  const t = COPY[data.locale];
  const badge = t.badges[data.targetKind];
  const senderLabel = data.brandName?.trim() || input.brand.trim() || 'Ludy';

  const textParts = [
    `[${badge}] ${subject}`,
    `${t.projectLabel}: ${data.projectName}`,
    `${t.portalLabel}: ${data.portalLabel}`,
    '',
    data.bodyText.trim(),
    '',
    ...(data.tainted ? [t.aiNotice, ''] : []),
    t.footerHint,
    `-- ${senderLabel}`,
  ];

  const html = [
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;max-width:600px;margin:0 auto;color:#111827">',
    `  <div style="font-size:12px;font-weight:600;color:#4f46e5;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px">${escapeHtml(badge)}</div>`,
    `  <h2 style="font-size:18px;line-height:1.35;margin:0 0 12px">${escapeHtml(subject)}</h2>`,
    `  <div style="font-size:13px;color:#4b5563;margin-bottom:16px"><strong>${escapeHtml(t.projectLabel)}:</strong> ${escapeHtml(data.projectName)} &middot; <strong>${escapeHtml(t.portalLabel)}:</strong> ${escapeHtml(data.portalLabel)}</div>`,
    `  <div style="font-size:14px;color:#1f2937">${renderParagraphs(data.bodyText)}</div>`,
    ...(data.tainted
      ? [
          `  <div style="margin:16px 0;padding:10px 12px;border-radius:6px;background:#fef3c7;border:1px solid #f59e0b;font-size:12px;color:#92400e">${escapeHtml(t.aiNotice)}</div>`,
        ]
      : []),
    `  <p style="margin:16px 0 0;font-size:12px;color:#6b7280">${escapeHtml(t.footerHint)}</p>`,
    `  <p style="margin:8px 0 0;font-size:12px;color:#9ca3af">${escapeHtml(senderLabel)}</p>`,
    '</div>',
  ].join('\n');

  return {
    subject,
    text: textParts.join('\n'),
    html,
  };
}

export const portalNotificationMailTemplate: MailTemplate = {
  async render(input) {
    return renderPortalNotificationMail(input);
  },
};
