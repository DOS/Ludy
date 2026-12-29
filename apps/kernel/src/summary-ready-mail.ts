// SPDX-License-Identifier: AGPL-3.0-only
// The "minutes draft ready" / rich post-meeting summary email (#3730, #13619, Refs #13392 Slice 3, ADR-0049, template meetings.summary_ready):
// - v1 link-only payloads (`{ lang, org, path }`) hold only the org name, language, and meeting link; no draft text or title.
// - v2 rich payloads (`{ lang, org, path, runId, recipientUserId }`) still store metadata ONLY in `mail_message.payload`;
//   `summaryReadyMailTemplate.render` fetches structured Summary, Decisions, Action Items, and meeting title at mail-render time
//   inside the sealed read-only `member_briefing` context (`meetings.summary_ready.mail_content`).
//   * Active recorder whose preview was deleted/redacted/expired degrades gracefully to link-only (`fallbackLinkOnly: true`).
//   * Removed/disabled/demoted/email-stale member (`queryBriefing` throws 42501) or internal attendee whose opt-in/reader access
//     was revoked (`fallbackLinkOnly: false`) fails closed (returns `null`, sending no email).
//   * Subject stays fixed and non-sensitive (meeting title renders inside the body only).
//   * HTML stays strictly <= 96 KB (Gmail clip-safe) with a >= 44px CTA touch target and full HTML escaping.
import {
  SUMMARY_READY_MAIL_CONTENT_COMMAND,
  followupClean,
  zSummaryReadyMail,
  zSummaryReadyMailContent,
  type SummaryMailPreviewActionItem,
  type SummaryReadyMailContent,
} from '@ludy/kernel-contract';
import type { MailTemplate } from './mail-queue.ts';

// Keep rendered HTML safely under Gmail's ~102 KB clipping boundary so the CTA button and footer are never clipped off.
const SUMMARY_MAIL_HTML_MAX_BYTES = 96 * 1024;
const MEETING_PATH_ID_RE = /\/meetings\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const COPY = {
  vi: {
    lead: 'Bản nháp biên bản do đồng nghiệp AI soạn đã sẵn sàng để bạn xem và chỉnh.',
    leadAttendee: 'Tóm tắt nhanh cuộc họp bạn tham dự do đồng nghiệp AI tổng hợp. Biên bản chính thức sẽ hiển thị trên trang cuộc họp khi người ghi xuất bản.',
    untitled: 'Cuộc họp không tiêu đề',
    summaryHeading: 'Tóm tắt cuộc họp',
    decisionsHeading: 'Quyết định chính',
    actionsHeading: 'Việc cần làm',
    whoLabel: 'Phụ trách',
    whenLabel: 'Hạn',
    trimmedNote: (shown: number, total: number) => `Đang hiển thị ${shown}/${total} mục; mở cuộc họp để xem đầy đủ.`,
    trimmedNoteAttendee: (shown: number, total: number) =>
      `Đang hiển thị ${shown}/${total} mục trong tóm tắt nhanh. Biên bản đầy đủ sẽ có trên trang cuộc họp khi người ghi xuất bản.`,
    open: 'Mở cuộc họp',
    openAttendee: 'Mở trang cuộc họp',
    aiNoteRecorder: 'Bản nháp này do đồng nghiệp AI tổng hợp. Hãy rà soát lại trước khi chia sẻ hoặc gửi email cho khách ngoài.',
    aiNoteAttendee: 'Tóm tắt nhanh này do đồng nghiệp AI tổng hợp và được chia sẻ tự động theo cài đặt của người ghi cuộc họp.',
    footerRecorder: (brand: string, org: string) =>
      `Thư này do ${brand} gửi cho người ghi cuộc họp của ${org}. Tắt thông báo này trong phần thông báo của Cài đặt.`,
    footerAttendee: (brand: string, org: string) =>
      `Thư này do ${brand} gửi cho thành viên tham dự cuộc họp của ${org}. Tắt thông báo này trong phần thông báo của Cài đặt.`,
  },
  en: {
    lead: 'The minutes draft written by the AI coworker is ready for you to review and edit.',
    leadAttendee: 'Quick summary of a meeting you attended, drafted by the AI coworker. Official minutes will appear on the meeting page once the recorder publishes them.',
    untitled: 'Untitled meeting',
    summaryHeading: 'Meeting summary',
    decisionsHeading: 'Key decisions',
    actionsHeading: 'Action items',
    whoLabel: 'Owner',
    whenLabel: 'Due',
    trimmedNote: (shown: number, total: number) => `Showing ${shown} of ${total} items; open the meeting to view all.`,
    trimmedNoteAttendee: (shown: number, total: number) =>
      `Showing ${shown} of ${total} items in this quick summary. Full minutes will appear on the meeting page once the recorder publishes them.`,
    open: 'Open the meeting',
    openAttendee: 'Open meeting page',
    aiNoteRecorder: 'Drafted by your AI coworker. Please review before publishing or emailing external guests.',
    aiNoteAttendee: 'Quick summary drafted by the AI coworker and shared automatically per the meeting recorder settings.',
    footerRecorder: (brand: string, org: string) =>
      `${brand} sent this to the person who recorded a meeting of ${org}. Turn this notice off in the notification settings.`,
    footerAttendee: (brand: string, org: string) =>
      `${brand} sent this to an internal attendee of a meeting in ${org}. Turn this notice off in the notification settings.`,
  },
} as const;

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

function cleanInline(value: string, max: number): string {
  const cleaned = followupClean(value, true);
  if (cleaned.length <= max) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

function cleanMultiline(value: string, max: number): string {
  const cleaned = followupClean(value, false);
  if (cleaned.length <= max) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

function renderLinkOnly(
  subject: string,
  lang: 'vi' | 'en',
  org: string,
  brand: string,
  url: string,
): { subject: string; text: string; html: string } {
  const t = COPY[lang];
  const text = [t.lead, '', `${t.open}: ${url}`, '', t.footerRecorder(brand, org)].join('\n');
  const html = `<!doctype html>
<html lang="${lang}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
<p>${escapeHtml(t.lead)}</p>
<p><a href="${escapeHtml(url)}">${escapeHtml(t.open)}</a></p>
<p style="font-size:13px;color:#57606a">${escapeHtml(t.footerRecorder(brand, org))}</p>
</body></html>`;
  return { subject, text, html };
}

function buildRichEmail(opts: {
  subject: string;
  lang: 'vi' | 'en';
  org: string;
  brand: string;
  url: string;
  meetingTitle: string;
  isRecorder: boolean;
  summary: string;
  decisions: readonly string[];
  actionItems: readonly SummaryMailPreviewActionItem[];
  decisionsTotal: number;
  actionsTotal: number;
}): { subject: string; text: string; html: string } {
  const t = COPY[opts.lang];
  const safeOrg = cleanInline(opts.org, 200);
  const safeBrand = cleanInline(opts.brand, 200);
  const safeTitle = cleanInline(opts.meetingTitle, 200) || t.untitled;
  const lead = opts.isRecorder ? t.lead : t.leadAttendee;
  const openLabel = opts.isRecorder ? t.open : t.openAttendee;
  const formatTrimmedNote = opts.isRecorder ? t.trimmedNote : t.trimmedNoteAttendee;
  const aiNote = opts.isRecorder ? t.aiNoteRecorder : t.aiNoteAttendee;
  const footer = opts.isRecorder ? t.footerRecorder(safeBrand, safeOrg) : t.footerAttendee(safeBrand, safeOrg);

  const summaryParagraphs = opts.summary
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p !== '');

  // Plain-text body
  const textParts: string[] = [safeTitle, '', lead];
  if (summaryParagraphs.length > 0) {
    textParts.push('', `${t.summaryHeading}:`, ...summaryParagraphs);
  }
  if (opts.decisions.length > 0) {
    textParts.push('', `${t.decisionsHeading}:`);
    for (const d of opts.decisions) {
      textParts.push(`- ${d}`);
    }
    if (opts.decisions.length < opts.decisionsTotal) {
      textParts.push(formatTrimmedNote(opts.decisions.length, opts.decisionsTotal));
    }
  }
  if (opts.actionItems.length > 0) {
    textParts.push('', `${t.actionsHeading}:`);
    for (const item of opts.actionItems) {
      const meta: string[] = [];
      if (item.who !== '') meta.push(`${t.whoLabel}: ${item.who}`);
      if (item.when !== '') meta.push(`${t.whenLabel}: ${item.when}`);
      textParts.push(meta.length > 0 ? `- ${item.title} (${meta.join(' | ')})` : `- ${item.title}`);
    }
    if (opts.actionItems.length < opts.actionsTotal) {
      textParts.push(formatTrimmedNote(opts.actionItems.length, opts.actionsTotal));
    }
  }
  textParts.push('', `${openLabel}: ${opts.url}`, '', aiNote, '', footer);

  // HTML body
  const htmlSections: string[] = [];
  if (summaryParagraphs.length > 0) {
    const paras = summaryParagraphs
      .map((p) => `<p style="margin:0 0 10px 0;white-space:pre-line">${escapeHtml(p)}</p>`)
      .join('');
    htmlSections.push(
      `<section style="margin:16px 0"><h2 style="margin:0 0 8px 0;font-size:15px;font-weight:600;color:#111827">${escapeHtml(t.summaryHeading)}</h2>${paras}</section>`,
    );
  }
  if (opts.decisions.length > 0) {
    const listItems = opts.decisions
      .map((d) => `<li style="margin:0 0 6px 0">${escapeHtml(d)}</li>`)
      .join('');
    const note =
      opts.decisions.length < opts.decisionsTotal
        ? `<p style="margin:6px 0 0 0;font-size:13px;color:#57606a">${escapeHtml(formatTrimmedNote(opts.decisions.length, opts.decisionsTotal))}</p>`
        : '';
    htmlSections.push(
      `<section style="margin:16px 0"><h2 style="margin:0 0 8px 0;font-size:15px;font-weight:600;color:#111827">${escapeHtml(t.decisionsHeading)}</h2><ul style="margin:0;padding-left:20px">${listItems}</ul>${note}</section>`,
    );
  }
  if (opts.actionItems.length > 0) {
    const listItems = opts.actionItems
      .map((item) => {
        const meta: string[] = [];
        if (item.who !== '') meta.push(`${t.whoLabel}: ${item.who}`);
        if (item.when !== '') meta.push(`${t.whenLabel}: ${item.when}`);
        const suffix =
          meta.length > 0
            ? ` <span style="font-size:13px;color:#57606a">(${escapeHtml(meta.join(' | '))})</span>`
            : '';
        return `<li style="margin:0 0 6px 0">${escapeHtml(item.title)}${suffix}</li>`;
      })
      .join('');
    const note =
      opts.actionItems.length < opts.actionsTotal
        ? `<p style="margin:6px 0 0 0;font-size:13px;color:#57606a">${escapeHtml(formatTrimmedNote(opts.actionItems.length, opts.actionsTotal))}</p>`
        : '';
    htmlSections.push(
      `<section style="margin:16px 0"><h2 style="margin:0 0 8px 0;font-size:15px;font-weight:600;color:#111827">${escapeHtml(t.actionsHeading)}</h2><ul style="margin:0;padding-left:20px">${listItems}</ul>${note}</section>`,
    );
  }

  const html = `<!doctype html>
<html lang="${opts.lang}"><body style="margin:0;padding:24px 16px;background-color:#f6f8fa;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
<div style="max-width:600px;margin:0 auto;background-color:#ffffff;border:1px solid #d0d7de;border-radius:8px;padding:24px">
<p style="margin:0 0 4px 0;font-size:12px;font-weight:600;color:#57606a">${escapeHtml(safeOrg)}</p>
<h1 style="margin:0 0 12px 0;font-size:18px;font-weight:700;color:#111827">${escapeHtml(safeTitle)}</h1>
<p style="margin:0 0 16px 0;color:#374151">${escapeHtml(lead)}</p>
${htmlSections.join('\n')}
<p style="margin:20px 0"><a href="${escapeHtml(opts.url)}" style="display:inline-block;min-height:44px;line-height:44px;padding:0 20px;background-color:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;font-size:14px">${escapeHtml(openLabel)}</a></p>
<p style="margin:16px 0 8px 0;padding-top:12px;border-top:1px solid #e5e7eb;font-size:13px;color:#57606a">${escapeHtml(aiNote)}</p>
<p style="margin:0;font-size:12px;color:#6b7280">${escapeHtml(footer)}</p>
</div>
</body></html>`;

  return { subject: opts.subject, text: textParts.join('\n'), html };
}

function renderBoundedRichEmail(opts: {
  subject: string;
  lang: 'vi' | 'en';
  org: string;
  brand: string;
  url: string;
  content: Extract<SummaryReadyMailContent, { available: true }>;
}): { subject: string; text: string; html: string } {
  const cleanedSummary = cleanMultiline(opts.content.summary, 8000);
  const cleanedDecisions = opts.content.decisions
    .map((d) => cleanInline(d, 500))
    .filter((d) => d !== '');
  const cleanedActions = opts.content.actionItems
    .map((item) => ({
      title: cleanInline(item.title, 300),
      who: cleanInline(item.who, 200),
      when: cleanInline(item.when, 200),
    }))
    .filter((item) => item.title !== '');

  let summary = cleanedSummary;
  let decisions = cleanedDecisions;
  let actionItems = cleanedActions;

  for (let pass = 0; pass < 8; pass += 1) {
    const rendered = buildRichEmail({
      subject: opts.subject,
      lang: opts.lang,
      org: opts.org,
      brand: opts.brand,
      url: opts.url,
      meetingTitle: opts.content.meetingTitle,
      isRecorder: opts.content.isRecorder,
      summary,
      decisions,
      actionItems,
      decisionsTotal: cleanedDecisions.length,
      actionsTotal: cleanedActions.length,
    });
    if (Buffer.byteLength(rendered.html, 'utf8') <= SUMMARY_MAIL_HTML_MAX_BYTES) {
      return rendered;
    }
    if (actionItems.length > 5) {
      actionItems = actionItems.slice(0, Math.floor(actionItems.length / 2));
    } else if (decisions.length > 5) {
      decisions = decisions.slice(0, Math.floor(decisions.length / 2));
    } else if (summary.length > 400) {
      summary = `${cleanMultiline(summary, Math.floor(summary.length / 2))}...`;
    } else {
      actionItems = actionItems.slice(0, 3);
      decisions = decisions.slice(0, 3);
      summary = cleanMultiline(summary, 200);
    }
  }
  return buildRichEmail({
    subject: opts.subject,
    lang: opts.lang,
    org: opts.org,
    brand: opts.brand,
    url: opts.url,
    meetingTitle: opts.content.meetingTitle,
    isRecorder: opts.content.isRecorder,
    summary: cleanMultiline(summary, 200),
    decisions: decisions.slice(0, 2),
    actionItems: actionItems.slice(0, 2),
    decisionsTotal: cleanedDecisions.length,
    actionsTotal: cleanedActions.length,
  });
}

export const summaryReadyMailTemplate: MailTemplate = {
  async render(input) {
    if (!input.subject) return null;
    // Merge data that is not exactly the template's throws; the queue records TEMPLATE_DATA.
    const mail = zSummaryReadyMail.parse(input.payload);
    const url = `${input.publicUrl.replace(/\/+$/, '')}${mail.path}`;

    // v2 sealed rich render whenever runId or recipientUserId is present: fail closed if incomplete or if
    // sealed queryBriefing is unavailable (never fall open to renderLinkOnly for v2 payloads).
    if (mail.runId !== undefined || mail.recipientUserId !== undefined) {
      if (!mail.runId || !mail.recipientUserId || !input.queryBriefing) {
        return null;
      }
      const pathMatch = MEETING_PATH_ID_RE.exec(mail.path);
      const meetingId = (typeof input.sourceId === 'string' && input.sourceId !== '' ? input.sourceId : pathMatch?.[1] ?? '').trim().toLowerCase();
      if (meetingId === '') return null;
      let rawContent: unknown;
      try {
        rawContent = await input.queryBriefing<SummaryReadyMailContent>(SUMMARY_READY_MAIL_CONTENT_COMMAND, {
          meetingId,
          runId: mail.runId,
        });
      } catch {
        // Fail closed (e.g. 42501 when member was removed/disabled/demoted or mail address became stale).
        return null;
      }
      const parsed = zSummaryReadyMailContent.safeParse(rawContent);
      if (!parsed.success) return null;
      if (!parsed.data.available) {
        return parsed.data.fallbackLinkOnly
          ? renderLinkOnly(input.subject, mail.lang, mail.org, input.brand, url)
          : null;
      }
      return renderBoundedRichEmail({
        subject: input.subject,
        lang: mail.lang,
        org: mail.org,
        brand: input.brand,
        url,
        content: parsed.data,
      });
    }

    // Pure v1 link-only payload (runId === undefined && recipientUserId === undefined): preserves legacy compatibility with zero meeting text.
    return renderLinkOnly(input.subject, mail.lang, mail.org, input.brand, url);
  },
};
