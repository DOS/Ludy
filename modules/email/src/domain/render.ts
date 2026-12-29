// SPDX-License-Identifier: AGPL-3.0-only
import type { EmailBlock, EmailTemplateKind, EmailTemplateLocale, LocalizationPack, ResolvedEmailUtmParams } from '@ludy/kernel-contract';
import { defaultLegalAddressForPack, resolveEmailDefaultPublicUrl } from './locale.ts';
import { appendUtmParams } from './utm.ts';

export interface RenderEmailTemplateOptions {
  readonly utm?: ResolvedEmailUtmParams | null | undefined;
  readonly substitute?: boolean | undefined;
  readonly localizationPack?: LocalizationPack | undefined;
  readonly countryCode?: string | null | undefined;
  readonly legalAddress?: string | null | undefined;
  readonly publicUrl?: string | null | undefined;
  readonly isTestEmail?: boolean | undefined;
  readonly hasTestReplyTo?: boolean | undefined;
}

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
// Truncates on UTF-16 surrogate boundaries so astral characters (for example, emoji) never split into lone surrogates.
export function cleanHeaderText(value: string, max = 240): string {
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  if (flat.length <= max) return flat.toWellFormed();
  let cut = Math.max(0, max - 1);
  if (cut > 0) {
    const lastCode = flat.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${flat.slice(0, cut).toWellFormed()}…`;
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
  return template.replace(/\{\{([a-zA-Z0-9_]{1,40})\}\}/g, (_match, key: string) => {
    const raw = fields[key];
    return raw === undefined || raw === null ? '' : cleanBodyText(String(raw));
  });
}

const TEMPLATE_VARIABLE_RE = /\{\{([a-zA-Z0-9_]{1,40})\}\}/g;

function collectTemplateVariables(value: string | null | undefined, seen: Set<string>, out: string[]): void {
  if (!value) return;
  for (const match of value.matchAll(TEMPLATE_VARIABLE_RE)) {
    const key = match[1];
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
}

export function extractEmailTemplateVariables(input: {
  readonly subject?: string | null | undefined;
  readonly preheader?: string | null | undefined;
  readonly blocks?: readonly EmailBlock[] | null | undefined;
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  collectTemplateVariables(input.subject, seen, out);
  collectTemplateVariables(input.preheader, seen, out);
  for (const block of input.blocks ?? []) {
    switch (block.type) {
      case 'heading':
      case 'text':
      case 'footer':
        collectTemplateVariables(block.text, seen, out);
        break;
      case 'button':
        collectTemplateVariables(block.label, seen, out);
        collectTemplateVariables(block.url, seen, out);
        break;
      case 'image':
        collectTemplateVariables(block.url, seen, out);
        collectTemplateVariables(block.alt, seen, out);
        break;
      case 'columns':
        for (const col of block.columns) {
          collectTemplateVariables(col.heading, seen, out);
          collectTemplateVariables(col.text, seen, out);
        }
        break;
      case 'promo':
        collectTemplateVariables(block.badge, seen, out);
        collectTemplateVariables(block.title, seen, out);
        collectTemplateVariables(block.body, seen, out);
        collectTemplateVariables(block.buttonLabel, seen, out);
        collectTemplateVariables(block.buttonUrl, seen, out);
        break;
      case 'divider':
        break;
    }
  }
  return out;
}

function resolveTemplateText(
  value: string,
  fields: Readonly<Record<string, string | null | undefined>>,
  substitute: boolean,
): string {
  return substitute ? substituteFields(value, fields) : cleanBodyText(value);
}

const EMAIL_FONT_STACK = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,Helvetica,sans-serif";

function renderMultilineHtml(text: string): string {
  return text
    .split(/\r?\n(?:\r?\n)+/)
    .map((para) => `<p style="margin:0 0 14px 0;font-family:${EMAIL_FONT_STACK};font-size:15px;line-height:1.6;color:#334155;word-break:break-word;">${escapeHtml(para).replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
}

function renderButtonHtml(label: string, url: string): string {
  const href = safeRenderedUrl(url);
  return `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0;"><tr><td style="border-radius:8px;background-color:#1d4ed8;"><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 22px;font-family:${EMAIL_FONT_STACK};font-size:15px;font-weight:600;line-height:1.25;color:#ffffff;text-decoration:none;border-radius:8px;">${escapeHtml(label)}</a></td></tr></table>`;
}

function renderBlockHtml(
  block: EmailBlock,
  fields: Readonly<Record<string, string | null | undefined>>,
  linkOpts?: {
    readonly utm?: ResolvedEmailUtmParams | null | undefined;
    readonly unsubscribeUrl?: string | null | undefined;
    readonly substitute?: boolean | undefined;
  },
): { html: string; text: string } {
  const shouldSubstitute = linkOpts?.substitute !== false;
  switch (block.type) {
    case 'heading': {
      const resolved = resolveTemplateText(block.text, fields, shouldSubstitute).trim();
      const tag = block.level === 1 ? 'h1' : block.level === 2 ? 'h2' : 'h3';
      const size = block.level === 1 ? '24px' : block.level === 2 ? '19px' : '16px';
      const weight = block.level === 3 ? '600' : '700';
      const spacing = block.level === 1 ? '16px' : block.level === 2 ? '14px' : '12px';
      return {
        html: `<${tag} style="margin:0 0 ${spacing} 0;font-family:${EMAIL_FONT_STACK};font-size:${size};font-weight:${weight};line-height:1.35;color:#0f172a;">${escapeHtml(resolved)}</${tag}>`,
        text: resolved,
      };
    }
    case 'text': {
      const resolved = resolveTemplateText(block.text, fields, shouldSubstitute).trim();
      const color = block.tone === 'muted' ? '#64748b' : '#1e293b';
      const size = block.tone === 'muted' ? '13px' : '15px';
      const lineHeight = block.tone === 'muted' ? '1.55' : '1.6';
      const html = resolved
        .split(/\r?\n(?:\r?\n)+/)
        .map(
          (para) =>
            `<p style="margin:0 0 14px 0;font-family:${EMAIL_FONT_STACK};font-size:${size};line-height:${lineHeight};color:${color};word-break:break-word;">${escapeHtml(para).replace(/\r?\n/g, '<br>')}</p>`,
        )
        .join('');
      return { html, text: resolved };
    }
    case 'button': {
      const label = resolveTemplateText(block.label, fields, shouldSubstitute).trim();
      const safeUrl = safeRenderedUrl(resolveTemplateText(block.url, fields, shouldSubstitute));
      const url = appendUtmParams(safeUrl, linkOpts?.utm, { unsubscribeUrl: linkOpts?.unsubscribeUrl });
      return {
        html: renderButtonHtml(label, url),
        text: `${label}: ${url}`,
      };
    }
    case 'image': {
      const url = safeRenderedUrl(resolveTemplateText(block.url, fields, shouldSubstitute), ['https:']);
      const alt = resolveTemplateText(block.alt, fields, shouldSubstitute).trim();
      const width = block.width ?? 560;
      if (url === '#') return { html: '', text: '' };
      return {
        html: `<div style="margin:18px 0;text-align:center;"><img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" width="${width}" style="max-width:100%;height:auto;border:0;display:block;margin:0 auto;border-radius:8px;"></div>`,
        text: alt ? `[${alt}] ${url}` : url,
      };
    }
    case 'divider':
      return {
        html: '<hr style="border:0;border-top:1px solid #e2e8f0;margin:22px 0;">',
        text: '---',
      };
    case 'columns': {
      const count = block.columns.length;
      const pct = count === 3 ? '33%' : '50%';
      const cells: string[] = [];
      const textParts: string[] = [];
      for (const col of block.columns) {
        const heading = col.heading ? resolveTemplateText(col.heading, fields, shouldSubstitute).trim() : '';
        const body = resolveTemplateText(col.text, fields, shouldSubstitute).trim();
        const headingHtml = heading
          ? `<div style="font-family:${EMAIL_FONT_STACK};font-weight:600;font-size:14px;line-height:1.4;color:#0f172a;margin:0 0 6px 0;">${escapeHtml(heading)}</div>`
          : '';
        const bodyHtml = `<div style="font-family:${EMAIL_FONT_STACK};font-size:14px;line-height:1.55;color:#334155;word-break:break-word;">${escapeHtml(body).replace(/\r?\n/g, '<br>')}</div>`;
        cells.push(`<td valign="top" width="${pct}" style="padding:14px 12px;vertical-align:top;">${headingHtml}${bodyHtml}</td>`);
        textParts.push(heading ? `${heading}\n${body}` : body);
      }
      return {
        html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;"><tr>${cells.join('')}</tr></table>`,
        text: textParts.join('\n\n'),
      };
    }
    case 'promo': {
      const badge = block.badge ? resolveTemplateText(block.badge, fields, shouldSubstitute).trim() : '';
      const title = resolveTemplateText(block.title, fields, shouldSubstitute).trim();
      const body = resolveTemplateText(block.body, fields, shouldSubstitute).trim();
      const btnLabel = block.buttonLabel ? resolveTemplateText(block.buttonLabel, fields, shouldSubstitute).trim() : '';
      const rawBtnUrl = block.buttonUrl ? safeRenderedUrl(resolveTemplateText(block.buttonUrl, fields, shouldSubstitute)) : '';
      const btnUrl = rawBtnUrl
        ? appendUtmParams(rawBtnUrl, linkOpts?.utm, { unsubscribeUrl: linkOpts?.unsubscribeUrl })
        : '';
      const badgeHtml = badge
        ? `<div style="display:inline-block;padding:3px 10px;margin-bottom:10px;font-family:${EMAIL_FONT_STACK};font-size:11px;font-weight:600;letter-spacing:0.02em;color:#1d4ed8;background-color:#dbeafe;border-radius:999px;">${escapeHtml(badge)}</div>`
        : '';
      const btnHtml = btnLabel && btnUrl ? renderButtonHtml(btnLabel, btnUrl) : '';
      const textLines = [badge ? `[${badge}] ${title}` : title, body];
      if (btnLabel && btnUrl) textLines.push(`${btnLabel}: ${btnUrl}`);
      return {
        html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:18px 0;background-color:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;"><tr><td style="padding:20px;font-family:${EMAIL_FONT_STACK};color:#0f172a;">${badgeHtml}<div style="font-size:17px;font-weight:700;line-height:1.35;color:#0f172a;margin:0 0 8px 0;">${escapeHtml(title)}</div>${renderMultilineHtml(body)}${btnHtml}</td></tr></table>`,
        text: textLines.join('\n'),
      };
    }
    case 'footer': {
      const resolved = resolveTemplateText(block.text, fields, shouldSubstitute).trim();
      return {
        html: `<p style="margin:18px 0 0 0;padding-top:14px;border-top:1px solid #e2e8f0;font-family:${EMAIL_FONT_STACK};font-size:12px;line-height:1.55;color:#64748b;">${escapeHtml(resolved)}</p>`,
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

  const html = `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:22px;border-top:1px solid #e2e8f0;"><tr><td style="padding-top:16px;font-family:${EMAIL_FONT_STACK};font-size:12px;line-height:1.55;color:#64748b;"><div>${escapeHtml(legalName)} &middot; ${escapeHtml(legalAddress)}</div><div style="margin-top:4px;">${escapeHtml(reasonLine)}</div><div style="margin-top:8px;"><a href="${escapeHtml(unsubUrl)}" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8;text-decoration:underline;">${escapeHtml(unsubLabel)}</a> &middot; <a href="${escapeHtml(prefUrl)}" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8;text-decoration:underline;">${escapeHtml(prefLabel)}</a></div></td></tr></table>`;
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
  options?: {
    localizationPack?: LocalizationPack | undefined;
    countryCode?: string | null | undefined;
    legalAddress?: string | null | undefined;
    publicUrl?: string | null | undefined;
  },
): MarketingFooterContext {
  const base = resolveEmailDefaultPublicUrl({
    explicitPublicUrl: options?.publicUrl ?? fields.app_url,
    localizationPack: options?.localizationPack,
  });
  return {
    legalName: orgName,
    legalAddress: options?.legalAddress?.trim() || defaultLegalAddressForPack(options?.localizationPack, locale, options?.countryCode),
    topicReason:
      fields.topic_name && fields.topic_name.trim()
        ? locale === 'vi'
          ? `bạn đã đăng ký nhận "${fields.topic_name.trim()}"`
          : `you subscribed to "${fields.topic_name.trim()}"`
        : locale === 'vi'
          ? 'bạn đã đồng ý nhận thông báo tiếp thị'
          : 'you opted in to marketing updates',
    unsubscribeUrl: fields.unsubscribe_url ?? `${base}/email/unsubscribe`,
    preferencesUrl: fields.preferences_url ?? `${base}/email/preferences`,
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
  options?: RenderEmailTemplateOptions,
): RenderedEmailTemplate {
  const shouldSubstitute = options?.substitute !== false;
  const subject = cleanHeaderText(resolveTemplateText(template.subject, fields, shouldSubstitute), 240);
  const preheader = cleanHeaderText(resolveTemplateText(template.preheader, fields, shouldSubstitute), 240);

  const resolvedFooter =
    template.kind === 'campaign'
      ? (marketingFooter ??
          defaultMarketingFooterContext(template.locale, fields.org_name ?? 'Ludy', fields, {
            localizationPack: options?.localizationPack,
            countryCode: options?.countryCode,
            legalAddress: options?.legalAddress,
            publicUrl: options?.publicUrl,
          }))
      : undefined;
  const linkOpts =
    options?.utm || !shouldSubstitute
      ? {
          ...(options?.utm
            ? {
                utm: options.utm,
                unsubscribeUrl: resolvedFooter?.unsubscribeUrl ?? fields.unsubscribe_url ?? null,
              }
            : {}),
          substitute: shouldSubstitute,
        }
      : undefined;

  const htmlParts: string[] = [];
  const textParts: string[] = [];

  for (const block of template.blocks) {
    const rendered = renderBlockHtml(block, fields, linkOpts);
    if (rendered.html) htmlParts.push(rendered.html);
    if (rendered.text) textParts.push(rendered.text);
  }

  if (resolvedFooter) {
    if (options?.isTestEmail) {
      const legalName = cleanHeaderText(resolvedFooter.legalName, 160);
      const testNotice =
        template.locale === 'vi'
          ? options.hasTestReplyTo
            ? `Đây là email gửi thử từ ${legalName} (chưa phải chiến dịch gửi thật). Vui lòng phản hồi email này nếu bạn không muốn nhận thêm thư thử.`
            : `Đây là email gửi thử từ ${legalName} (chưa phải chiến dịch gửi thật).`
          : options.hasTestReplyTo
            ? `This is a test email from ${legalName} (not a live campaign send). Reply to this email if you do not want further test sends.`
            : `This is a test email from ${legalName} (not a live campaign send).`;
      htmlParts.push(
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:22px;border-top:1px solid #e2e8f0;"><tr><td style="padding-top:16px;font-family:${EMAIL_FONT_STACK};font-size:12px;line-height:1.55;color:#64748b;">${escapeHtml(testNotice)}</td></tr></table>`,
      );
      textParts.push(`---\n${testNotice}`);
    } else {
      const renderedFooter = renderMarketingFooter(template.locale, resolvedFooter);
      htmlParts.push(renderedFooter.html);
      textParts.push(renderedFooter.text);
    }
  }

  const preheaderHtml = preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}</div>`
    : '';

  const html = `<!doctype html>
<html lang="${template.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background-color:#f4f6f8;font-family:${EMAIL_FONT_STACK};color:#0f172a;-webkit-text-size-adjust:100%;">
${preheaderHtml}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f4f6f8;padding:28px 12px;">
<tr><td align="center">
<table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:12px;">
<tr><td style="padding:32px 28px;font-family:${EMAIL_FONT_STACK};color:#0f172a;">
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
