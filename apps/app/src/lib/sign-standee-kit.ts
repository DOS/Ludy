// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for counter, branch, and campaign QR standee kits.
// Zero React imports, zero network fetches, strict HTML/CSS sanitization, and zero secret token exposure in printed text.

export type StandeeLayout = 'a5' | 'a4' | 'sheet-2up' | 'sheet-4up';

const HASH_CHAR = String.fromCharCode(35);
export const STANDEE_DEFAULT_ACCENT = `${HASH_CHAR}5b21b6`;
const QR_BG_HEX = `${HASH_CHAR}ffffff`;
const QR_FG_HEX = `${HASH_CHAR}000000`;
export const STANDEE_MAX_BRANCHES = 12;
const STANDEE_MAX_SLUG_LENGTH = 48;

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_QR_PATH_RE = /^[MmHhVvLlZz0-9.,\s-]+$/;
const SAFE_VIEWBOX_RE = /^0 0 \d{1,4} \d{1,4}$/;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;

/** Converts a branch or campaign label (including Vietnamese diacritics and d-stroke) into a clean ASCII kebab slug. */
export function sanitizeCampaignSlug(label: string): string {
  const normalized = label
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (normalized.length <= STANDEE_MAX_SLUG_LENGTH) {
    return normalized;
  }
  return normalized.slice(0, STANDEE_MAX_SLUG_LENGTH).replace(/-+$/g, '');
}

/**
 * Safely appends utm_source=counter and utm_campaign=<slug> before any #<token> fragment.
 * Never alters or logs the fragment token, and returns baseUrl unchanged when the campaign slug is empty.
 */
export function buildStandeeTargetUrl(baseUrl: string, branchOrCampaignLabel: string): string {
  const trimmed = baseUrl.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return '';

  const slug = sanitizeCampaignSlug(branchOrCampaignLabel);
  if (!slug) return trimmed;

  const hashIndex = trimmed.indexOf('#');
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex) : '';

  const queryIndex = beforeHash.indexOf('?');
  const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const queryPart = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '';

  const params = new URLSearchParams(queryPart);
  params.set('utm_source', 'counter');
  params.set('utm_campaign', slug);

  return `${pathPart}?${params.toString()}${hashPart}`;
}

/** Validates a 6-digit hex color or falls back to the default accent so CSS injection is impossible. */
export function sanitizeAccentColor(color: string | null | undefined): string {
  if (typeof color !== 'string') return STANDEE_DEFAULT_ACCENT;
  const trimmed = color.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : STANDEE_DEFAULT_ACCENT;
}

/** Escapes HTML special characters for safe interpolation inside standalone printable standee documents. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Strips any #<token> fragment and query string so printed text shows only safe origin + path. */
export function sanitizeDisplayUrl(rawUrl: string): string {
  const cleaned = rawUrl.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned) return '';

  const withoutHash = cleaned.split('#')[0] ?? '';
  if (!withoutHash) return '';

  try {
    const parsed = new URL(withoutHash);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const withoutQuery = withoutHash.split('?')[0] ?? '';
    return withoutQuery.startsWith('/') ? withoutQuery : '';
  }
}

/** Parses newline-separated branch labels for multi-card printable sheets (deduplicated, capped at maxBranches). */
export function parseBranchLabels(rawMultiline: string, maxBranches = STANDEE_MAX_BRANCHES): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawLine of rawMultiline.split(/\r?\n/)) {
    const cleaned = rawLine.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(cleaned);
    if (out.length >= maxBranches) break;
  }
  return out;
}

/** Builds a standalone vector SVG string for offline QR download, validating viewBox and path data strictly. */
export function buildStandeeQrSvgMarkup(input: {
  viewBox: string;
  pathD: string;
  size?: number | undefined;
}): string {
  const safeViewBox = SAFE_VIEWBOX_RE.test(input.viewBox.trim()) ? input.viewBox.trim() : '0 0 33 33';
  const safePath = SAFE_QR_PATH_RE.test(input.pathD) ? input.pathD : '';
  const rawSize = typeof input.size === 'number' && Number.isFinite(input.size) ? input.size : 512;
  const size = Math.max(128, Math.min(2048, Math.round(rawSize)));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${safeViewBox}" width="${size}" height="${size}" shape-rendering="crispEdges">`,
    `<rect width="100%" height="100%" fill="${QR_BG_HEX}"/>`,
    `<path d="${safePath}" fill="${QR_FG_HEX}"/>`,
    '</svg>',
  ].join('');
}

export interface StandeeCardData {
  branchLabel?: string | null | undefined;
  headline?: string | null | undefined;
  ctaLine?: string | null | undefined;
  targetUrl: string;
  qrSvgPath: string;
  qrViewBoxSize: number;
}

export interface StandeePrintHtmlInput {
  orgName?: string | null | undefined;
  templateTitle: string;
  accentColor?: string | null | undefined;
  layout: StandeeLayout;
  locale: 'vi' | 'en';
  cards: readonly StandeeCardData[];
  footerNote?: string | null | undefined;
}

function sanitizeLineText(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

function chunkCards<T>(items: readonly T[], perPage: number): T[][] {
  const pages: T[][] = [];
  for (let i = 0; i < items.length; i += perPage) {
    pages.push(items.slice(i, i + perPage));
  }
  return pages;
}

/**
 * Generates a self-contained, zero-script, zero-external-request printable HTML standee document.
 * Supports single A5 counter tents, single A4 posters, and 2-up / 4-up multi-branch sheets.
 */
export function buildStandeePrintHtml(input: StandeePrintHtmlInput): string {
  const locale = input.locale === 'en' ? 'en' : 'vi';
  const safeLayout: StandeeLayout =
    input.layout === 'a5' ||
    input.layout === 'a4' ||
    input.layout === 'sheet-2up' ||
    input.layout === 'sheet-4up'
      ? input.layout
      : 'a5';
  const safeAccent = sanitizeAccentColor(input.accentColor);
  const cleanOrgName = sanitizeLineText(input.orgName) || 'Ludy';
  const cleanTemplateTitle =
    sanitizeLineText(input.templateTitle) || (locale === 'en' ? 'Self-serve signing' : 'Ký tài liệu trực tiếp');
  const cleanFooterNote = sanitizeLineText(input.footerNote);

  const safeOrg = escapeHtml(cleanOrgName);
  const safeTemplateTitle = escapeHtml(cleanTemplateTitle);
  const safeFooter = escapeHtml(cleanFooterNote);

  const steps =
    locale === 'en'
      ? [
          '1. Open your phone camera',
          '2. Scan the QR code and enter your details',
          '3. Sign directly and receive your sealed copy',
        ]
      : [
          '1. Mở camera điện thoại hoặc Zalo',
          '2. Quét mã QR và điền thông tin ký',
          '3. Ký trực tiếp và nhận bản đã niêm phong',
        ];

  const defaultCta =
    locale === 'en'
      ? 'Scan to review and sign directly on your phone.'
      : 'Quét mã để xem và ký tài liệu trực tiếp trên điện thoại.';

  const toolbarText =
    locale === 'en'
      ? 'Press Ctrl+P (or Cmd+P on Mac) to print or save as PDF. Enable background graphics for accent colors.'
      : 'Nhấn Ctrl+P (hoặc Cmd+P trên Mac) để in hoặc lưu PDF. Bật Đồ họa nền (Background graphics) để giữ màu thương hiệu.';

  const pageCss =
    safeLayout === 'a5'
      ? '@page { size: A5 portrait; margin: 10mm; }'
      : safeLayout === 'sheet-2up'
        ? '@page { size: A4 landscape; margin: 10mm; }'
        : safeLayout === 'sheet-4up'
          ? '@page { size: A4 portrait; margin: 8mm; }'
          : '@page { size: A4 portrait; margin: 14mm; }';

  const isSheet = safeLayout === 'sheet-2up' || safeLayout === 'sheet-4up';
  const cardsPerPage = safeLayout === 'sheet-4up' ? 4 : safeLayout === 'sheet-2up' ? 2 : 1;
  const effectiveCards = input.cards.slice(0, isSheet ? STANDEE_MAX_BRANCHES : 1);
  const pages = chunkCards(effectiveCards, cardsPerPage);

  const qrPixelSize =
    safeLayout === 'a4' ? 280 : safeLayout === 'a5' ? 210 : safeLayout === 'sheet-2up' ? 184 : 132;

  const renderCard = (card: StandeeCardData): string => {
    const branchText = sanitizeLineText(card.branchLabel);
    const headlineText = sanitizeLineText(card.headline) || cleanTemplateTitle;
    const ctaText = sanitizeLineText(card.ctaLine) || defaultCta;
    const displayUrl = sanitizeDisplayUrl(card.targetUrl);

    const safeBranch = escapeHtml(branchText);
    const safeHeadline = escapeHtml(headlineText);
    const safeCta = escapeHtml(ctaText);
    const safeDisplayUrl = escapeHtml(displayUrl);
    const safePath = SAFE_QR_PATH_RE.test(card.qrSvgPath) ? card.qrSvgPath : '';
    const safeSize = Number.isInteger(card.qrViewBoxSize) && card.qrViewBoxSize > 0 && card.qrViewBoxSize <= 2000
      ? card.qrViewBoxSize
      : 33;
    const qrAria = escapeHtml(
      locale === 'en'
        ? `QR code for ${headlineText}${branchText ? ` (${branchText})` : ''}`
        : `Mã QR cho ${headlineText}${branchText ? ` (${branchText})` : ''}`,
    );

    const showSubtitle = headlineText.toLowerCase() !== cleanTemplateTitle.toLowerCase();

    return [
      `<article class="standee-card standee-card--${safeLayout}">`,
      '  <div class="accent-bar" aria-hidden="true"></div>',
      '  <header class="card-header">',
      `    <div class="org-name">${safeOrg}</div>`,
      safeBranch ? `    <div class="branch-badge">${safeBranch}</div>` : '',
      '  </header>',
      '  <div class="card-body">',
      `    <h1 class="headline">${safeHeadline}</h1>`,
      showSubtitle ? `    <p class="subtitle">${safeTemplateTitle}</p>` : '',
      `    <p class="cta">${safeCta}</p>`,
      '    <div class="qr-frame">',
      `      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeSize} ${safeSize}" width="${qrPixelSize}" height="${qrPixelSize}" role="img" aria-label="${qrAria}" shape-rendering="crispEdges">`,
      `        <rect width="100%" height="100%" fill="${QR_BG_HEX}"/>`,
      `        <path d="${safePath}" fill="${QR_FG_HEX}"/>`,
      '      </svg>',
      '    </div>',
      '    <ol class="steps">',
      ...steps.map((step) => `      <li>${escapeHtml(step)}</li>`),
      '    </ol>',
      '  </div>',
      '  <footer class="card-footer">',
      safeDisplayUrl ? `    <div class="display-url">${safeDisplayUrl}</div>` : '',
      safeFooter ? `    <div class="footer-note">${safeFooter}</div>` : '',
      '  </footer>',
      '</article>',
    ]
      .filter(Boolean)
      .join('\n');
  };

  const renderedPages = pages
    .map(
      (pageCards, idx) =>
        `<section class="sheet sheet--${safeLayout}${idx < pages.length - 1 ? ' sheet--break' : ''}">\n${pageCards
          .map(renderCard)
          .join('\n')}\n</section>`,
    )
    .join('\n');

  const docTitle = escapeHtml(
    locale === 'en' ? `${cleanTemplateTitle} - QR Standee` : `${cleanTemplateTitle} - Biển QR tự ký`,
  );

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${docTitle}</title>
  <style>
    ${pageCss}
    :root {
      color-scheme: light;
      --accent: ${safeAccent};
      --ink: CanvasText;
      --muted: color-mix(in srgb, CanvasText 68%, transparent);
      --border: color-mix(in srgb, CanvasText 22%, transparent);
      --surface: Canvas;
      --soft: color-mix(in srgb, CanvasText 4%, Canvas);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--soft);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.45;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-tip {
      max-width: 780px;
      margin: 0 auto 16px;
      padding: 12px 16px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-size: 13px;
      text-align: center;
    }
    .sheet {
      margin: 0 auto 20px;
      background: var(--surface);
    }
    .sheet--a5 {
      max-width: 148mm;
      border-radius: 14px;
    }
    .sheet--a4 {
      max-width: 196mm;
      border-radius: 16px;
    }
    .sheet--sheet-2up {
      max-width: 277mm;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10mm;
      padding: 6mm;
      background: transparent;
    }
    .sheet--sheet-4up {
      max-width: 194mm;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6mm;
      padding: 4mm;
      background: transparent;
    }
    .sheet--break {
      break-after: page;
      page-break-after: always;
    }
    .standee-card {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: 14px;
      overflow: hidden;
      text-align: center;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .standee-card--sheet-2up,
    .standee-card--sheet-4up {
      border-style: dashed;
      border-color: color-mix(in srgb, CanvasText 38%, transparent);
    }
    .accent-bar {
      height: 10px;
      width: 100%;
      background: var(--accent);
    }
    .standee-card--a4 .accent-bar {
      height: 14px;
    }
    .card-header {
      padding: 16px 20px 6px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 6px;
    }
    .standee-card--sheet-4up .card-header {
      padding: 10px 12px 4px;
    }
    .org-name {
      font-size: 14px;
      font-weight: 700;
      color: var(--accent);
      letter-spacing: 0.01em;
    }
    .standee-card--a4 .org-name {
      font-size: 18px;
    }
    .standee-card--sheet-4up .org-name {
      font-size: 13px;
    }
    .branch-badge {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 999px;
      border: 1.5px solid var(--accent);
      color: var(--accent);
      background: var(--soft);
      font-size: 13px;
      font-weight: 600;
    }
    .standee-card--sheet-4up .branch-badge {
      font-size: 12px;
      padding: 2px 10px;
    }
    .card-body {
      padding: 8px 20px 14px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
    }
    .standee-card--a4 .card-body {
      padding: 14px 28px 20px;
      gap: 14px;
    }
    .standee-card--sheet-4up .card-body {
      padding: 6px 12px 10px;
      gap: 6px;
    }
    .headline {
      margin: 0;
      font-size: 20px;
      font-weight: 700;
      color: var(--ink);
      line-height: 1.25;
    }
    .standee-card--a4 .headline {
      font-size: 28px;
    }
    .standee-card--sheet-4up .headline {
      font-size: 15px;
    }
    .subtitle {
      margin: 0;
      font-size: 13px;
      color: var(--muted);
    }
    .cta {
      margin: 0;
      max-width: 420px;
      font-size: 14px;
      color: var(--muted);
    }
    .standee-card--a4 .cta {
      font-size: 16px;
    }
    .standee-card--sheet-4up .cta {
      font-size: 12px;
    }
    .qr-frame {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 12px;
      border: 2px solid var(--accent);
      border-radius: 14px;
      background: Canvas;
    }
    .standee-card--sheet-4up .qr-frame {
      padding: 8px;
      border-radius: 10px;
    }
    .steps {
      margin: 4px 0 0;
      padding: 0;
      list-style: none;
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 13px;
      color: var(--ink);
    }
    .standee-card--a4 .steps {
      font-size: 15px;
      gap: 6px;
    }
    .standee-card--sheet-4up .steps {
      font-size: 12px;
      gap: 2px;
    }
    .card-footer {
      padding: 10px 16px 14px;
      border-top: 1px solid var(--border);
      background: var(--soft);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .standee-card--sheet-4up .card-footer {
      padding: 8px 10px;
    }
    .display-url {
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      word-break: break-all;
    }
    .footer-note {
      font-size: 12px;
      color: var(--muted);
    }
    @media print {
      body {
        padding: 0;
        background: Canvas;
      }
      .print-tip {
        display: none;
      }
      .sheet {
        margin: 0;
        max-width: none;
        padding: 0;
      }
    }
  </style>
</head>
<body>
  <div class="print-tip">${escapeHtml(toolbarText)}</div>
  ${renderedPages}
</body>
</html>`;
}
