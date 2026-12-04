// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailBlock, EmailTemplateKind, EmailTemplateLocale } from '@ludy/kernel-contract';

export interface MarketingFooterContext {
  legalName: string;
  legalAddress: string;
  topicReason: string;
  unsubscribeUrl: string;
  preferencesUrl: string;
}

export interface RenderedEmailTemplate {
  subject: string;
  preheader: string;
  html: string;
  text: string;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

// One-line header text with control, line-separator, and bidi override characters stripped.
export function cleanHeaderText(value: string, max = 240): string {
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// Strip bidi overrides and control chars (except newlines/tabs inside body copy) before interpolation.
function cleanBodyText(value: string): string {
  return value.replace(/\p{Cf}+/gu, '');
}

export function safeRenderedUrl(rawUrl: string, protocols: readonly string[] = ['https:', 'http:']): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (protocols.includes(parsed.protocol)) return parsed.toString();
    return '#';
  } catch {
    return '#';
  }
}

export function substituteFields(template: string, fields: Readonly<Record<string, string | null | undefined>>): string {
  return template.replace(/\{\{([a-z0-9_]+)\}\}/g, (_match, key: string) => {
    const raw = fields[key];
    return raw === undefined || raw === null ? '' : cleanBodyText(String(raw));
  });
}

function renderMultilineHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) => `<p style="margin:0 0 14px 0;font-size:15px;line-height:1.55;">${escapeHtml(para).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function renderButtonHtml(label: string, url: string): string {
  const href = safeRenderedUrl(url);
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;"><tr><td style="border-radius:6px;background-color:#1f6feb;"><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:11px 18px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(label)}</a></td></tr></table>`;
}

function renderBlockHtml(block: EmailBlock, fields: Readonly<Record<string, string | null | undefined>>): { html: string; text: string } {
  switch (block.type) {
    case 'heading': {
      const resolved = substituteFields(block.text, fields).trim();
      const tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
      const size = block.level === 1 ? '22px' : block.level === 2 ? '18px' : '16px';
      return {
        html: `<${tag} style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:${size};line-height:1.35;color:#1f2328;">${escapeHtml(resolved)}</${tag}>`,
        text: resolved,
      };
    }
    case 'text': {
      const resolved = substituteFields(block.text, fields).trim();
      const color = block.tone === 'muted' ? '#57606a' : '#1f2328';
      const size = block.tone === 'muted' ? '13px' : '15px';
      const html = resolved
        .split(/\n{2,}/)
        .map(
          (para) =>
            `<p style="margin:0 0 14px 0;font-family:Arial,Helvetica,sans-serif;font-size:${size};line-height:1.55;color:${color};word-break:break-word;">${escapeHtml(para).replace(/\n/g, '<br>')}</p>`,
        )
        .join('');
      return { html, text: resolved };
    }
    case 'button': {
      const label = substituteFields(block.label, fields).trim();
      const url = safeRenderedUrl(substituteFields(block.url, fields));
      return {
        html: renderButtonHtml(label, url),
        text: `${label}: ${url}`,
      };
    }
    case 'image': {
      const url = safeRenderedUrl(substituteFields(block.url, fields), ['https:']);
      const alt = substituteFields(block.alt, fields).trim();
      const width = block.width ?? 560;
      if (url === '#') return { html: '', text: '' };
      return {
        html: `<div style="margin:16px 0;text-align:center;"><img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" width="${width}" style="max-width:100%;height:auto;border:0;display:block;margin:0 auto;border-radius:6px;"></div>`,
        text: alt ? `[${alt}] ${url}` : url,
      };
    }
    case 'divider':
      return {
        html: '<hr style="border:0;border-top:1px solid #d0d7de;margin:20px 0;">',
        text: '---',
      };
    case 'columns': {
      const count = block.columns.length;
      const pct = count === 3 ? '33%' : '50%';
      const cells: string[] = [];
      const textParts: string[] = [];
      for (const col of block.columns) {
        const heading = col.heading ? substituteFields(col.heading, fields).trim() : '';
        const body = substituteFields(col.text, fields).trim();
        const headingHtml = heading
          ? `<div style="font-weight:600;font-size:14px;color:#1f2328;margin:0 0 6px 0;">${escapeHtml(heading)}</div>`
          : '';
        const bodyHtml = `<div style="font-size:14px;line-height:1.5;color:#1f2328;">${escapeHtml(body).replace(/\n/g, '<br>')}</div>`;
        cells.push(`<td valign="top" width="${pct}" style="padding:8px;vertical-align:top;">${headingHtml}${bodyHtml}</td>`);
        textParts.push(heading ? `${heading}\n${body}` : body);
      }
      return {
        html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:12px 0;background-color:#f6f8fa;border-radius:6px;"><tr>${cells.join('')}</tr></table>`,
        text: textParts.join('\n\n'),
      };
    }
    case 'promo': {
      const badge = block.badge ? substituteFields(block.badge, fields).trim() : '';
      const title = substituteFields(block.title, fields).trim();
      const body = substituteFields(block.body, fields).trim();
      const btnLabel = block.buttonLabel ? substituteFields(block.buttonLabel, fields).trim() : '';
      const btnUrl = block.buttonUrl ? safeRenderedUrl(substituteFields(block.buttonUrl, fields)) : '';
      const badgeHtml = badge
        ? `<div style="display:inline-block;padding:2px 8px;margin-bottom:8px;font-size:11px;font-weight:600;color:#0969da;background-color:#ddf4ff;border-radius:999px;">${escapeHtml(badge)}</div>`
        : '';
      const btnHtml = btnLabel && btnUrl ? renderButtonHtml(btnLabel, btnUrl) : '';
      const textLines = [badge ? `[${badge}] ${title}` : title, body];
      if (btnLabel && btnUrl) textLines.push(`${btnLabel}: ${btnUrl}`);
      return {
        html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;background-color:#f6f8fa;border:1px solid #d0d7de;border-radius:8px;"><tr><td style="padding:18px;font-family:Arial,Helvetica,sans-serif;color:#1f2328;">${badgeHtml}<div style="font-size:16px;font-weight:600;margin:0 0 8px 0;">${escapeHtml(title)}</div>${renderMultilineHtml(body)}${btnHtml}</td></tr></table>`,
        text: textLines.join('\n'),
      };
    }
    case 'footer': {
      const resolved = substituteFields(block.text, fields).trim();
      return {
        html: `<p style="margin:16px 0 0 0;padding-top:12px;border-top:1px solid #eaeef2;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#57606a;">${escapeHtml(resolved)}</p>`,
        text: resolved,
      };
    }
  }
}

export function renderMarketingFooter(
  locale: EmailTemplateLocale,
  footer: MarketingFooterContext,
): { html: string; text: string } {
  const legalName = cleanHeaderText(footer.legalName, 160);
  const legalAddress = cleanHeaderText(footer.legalAddress, 240);
  const topicReason = cleanHeaderText(footer.topicReason, 200);
  const unsubUrl = safeRenderedUrl(footer.unsubscribeUrl);
  const prefUrl = safeRenderedUrl(footer.preferencesUrl);

  const reasonLine =
    locale === 'vi'
      ? `Bạn nhận được thư này vì ${topicReason}.`
      : `You received this email because ${topicReason}.`;
  // Both Vietnamese and English opt-out and preference links are mandatory on every marketing mail (Decree 91/2020/ND-CP, email plan section 3.5 / 3.12).
  const unsubLabel = 'Hủy đăng ký / Unsubscribe';
  const prefLabel = 'Tùy chọn nhận thư / Email preferences';

  const html = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:20px;border-top:1px solid #d0d7de;"><tr><td style="padding-top:14px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.55;color:#57606a;"><div>${escapeHtml(legalName)} &middot; ${escapeHtml(legalAddress)}</div><div style="margin-top:4px;">${escapeHtml(reasonLine)}</div><div style="margin-top:6px;"><a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#0969da;text-decoration:underline;">${escapeHtml(unsubLabel)}</a> &middot; <a href="${escapeHtml(prefUrl)}" target="_blank" rel="noopener noreferrer" style="color:#0969da;text-decoration:underline;">${escapeHtml(prefLabel)}</a></div></td></tr></table>`;
  const text = [
    '---',
    `${legalName} · ${legalAddress}`,
    reasonLine,
    `${unsubLabel}: ${unsubUrl}`,
    `${prefLabel}: ${prefUrl}`,
  ].join('\n');
  return { html, text };
}

export function defaultMarketingFooterContext(
  locale: EmailTemplateLocale,
  orgName: string,
  fields: Readonly<Record<string, string | null | undefined>>,
): MarketingFooterContext {
  return {
    legalName: orgName,
    legalAddress: locale === 'vi' ? 'Việt Nam' : 'Vietnam',
    topicReason:
      fields.topic_name && fields.topic_name.trim()
        ? locale === 'vi'
          ? `bạn đã đăng ký nhận "${fields.topic_name.trim()}"`
          : `you subscribed to "${fields.topic_name.trim()}"`
        : locale === 'vi'
          ? 'bạn đã đồng ý nhận thông báo tiếp thị'
          : 'you opted in to marketing updates',
    unsubscribeUrl: fields.unsubscribe_url ?? 'https://ludy.vn/email/unsubscribe',
    preferencesUrl: fields.preferences_url ?? 'https://ludy.vn/email/preferences',
  };
}

export function renderEmailTemplate(
  template: {
    kind: EmailTemplateKind;
    locale: EmailTemplateLocale;
    subject: string;
    preheader: string;
    blocks: readonly EmailBlock[];
  },
  fields: Readonly<Record<string, string | null | undefined>>,
  marketingFooter?: MarketingFooterContext,
): RenderedEmailTemplate {
  const subject = cleanHeaderText(substituteFields(template.subject, fields), 240);
  const preheader = cleanHeaderText(substituteFields(template.preheader, fields), 240);

  const htmlParts: string[] = [];
  const textParts: string[] = [];

  for (const block of template.blocks) {
    const rendered = renderBlockHtml(block, fields);
    if (rendered.html) htmlParts.push(rendered.html);
    if (rendered.text) textParts.push(rendered.text);
  }

  if (template.kind === 'campaign') {
    const footer = marketingFooter ?? defaultMarketingFooterContext(template.locale, fields.org_name ?? 'Ludy', fields);
    const renderedFooter = renderMarketingFooter(template.locale, footer);
    htmlParts.push(renderedFooter.html);
    textParts.push(renderedFooter.text);
  }

  const preheaderHtml = preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}</div>`
    : '';

  const html = `<!doctype html>
<html lang="${template.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background-color:#f6f8fa;font-family:Arial,Helvetica,sans-serif;color:#1f2328;">
${preheaderHtml}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f6f8fa;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #d0d7de;border-radius:8px;">
<tr><td style="padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1f2328;">
${htmlParts.join('\n')}
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;

  return {
    subject,
    preheader,
    html,
    text: textParts.join('\n\n'),
  };
}
