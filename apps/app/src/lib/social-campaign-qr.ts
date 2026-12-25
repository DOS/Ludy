// SPDX-License-Identifier: AGPL-3.0-only
// Pure local helpers for Offline-to-Online Campaign QR Studio (#12630, Wave H4):
// - Builds /q/<code> public URLs on the Ludy server origin.
// - Renders QR SVG & PNG locally via @ludy/l10n-vn (zero external QR SaaS URLs).
// - Builds self-contained @media print HTML for A6 packaging cards and folded counter table-tents.
import type { CampaignQrSummary } from '@ludy/kernel-contract';
import { money, qrPng, safeQrSvgPath, toMoney } from '@ludy/l10n-vn';
import { serverOrigin } from './api-base.ts';
import {
  STANDEE_DEFAULT_ACCENT,
  buildStandeeQrSvgMarkup,
  escapeHtml,
  sanitizeAccentColor,
  sanitizeDisplayUrl,
} from './sign-standee-kit.ts';

export type CampaignQrPrintFormat = 'a6' | 'table_tent';

const HASH_CHAR = String.fromCharCode(35);
const QR_BG_HEX = `${HASH_CHAR}ffffff`;
const QR_FG_HEX = `${HASH_CHAR}000000`;
const SAFE_QR_PATH_RE = /^[MmHhVvLlZz0-9.,\s-]+$/;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;

function cleanText(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Builds the canonical short public redirect URL (/q/<code>) for a campaign QR code. */
export function campaignQrPublicUrl(code: string, origin?: string): string {
  const base = (origin ?? (typeof location === 'undefined' ? '' : serverOrigin())).replace(/\/+$/, '');
  const cleanCode = code.trim().replace(/[^A-Za-z0-9]/g, '');
  return `${base}/q/${cleanCode}`;
}

/** Generates a standalone local SVG string for downloading or printing a campaign QR code. */
export function buildCampaignQrSvgMarkup(url: string, size = 512): string | null {
  const encoded = safeQrSvgPath(url, 2);
  if (!encoded.ok) return null;
  return buildStandeeQrSvgMarkup({
    viewBox: encoded.viewBox,
    pathD: encoded.d,
    size,
  });
}

/** Generates local PNG bytes for downloading a campaign QR code without any external service. */
export function buildCampaignQrPngBytes(url: string, scale = 8): Uint8Array | null {
  if (!url.trim()) return null;
  return qrPng(url, scale, 4);
}

export interface CampaignQrCardPrintInput {
  readonly brandName?: string | null | undefined;
  readonly campaignName: string;
  readonly placementLabel: string;
  readonly headline: string;
  readonly ctaText: string;
  readonly publicUrl: string;
  readonly format: CampaignQrPrintFormat;
  readonly locale: 'vi' | 'en';
  readonly accentColor?: string | null | undefined;
}

/**
 * Opens a self-contained printable QR HTML document in a new tab without passing `noopener` in
 * `window.open()` features (which returns `null` per HTML spec even when the tab succeeds).
 * Clears `win.opener = null` before navigating to the blob URL and revokes the blob after 60 s.
 */
export function openCampaignQrPrintHtml(html: string): boolean {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);
  const win = window.open('', '_blank');
  if (!win) {
    URL.revokeObjectURL(blobUrl);
    return false;
  }
  win.opener = null;
  win.location.replace(blobUrl);
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  return true;
}

/**
 * Aggregates QR Studio header stats across QR codes:
 * - Scans (`totalScans`, `scans30d`) are summed per QR code.
 * - Attributed leads, won deals, and confirmed revenue are deduplicated by `utmCampaign`
 *   (case-insensitive) so multiple QR codes sharing one campaign never double-count money.
 */
export function summarizeCampaignQrTotals(items: readonly CampaignQrSummary[]): {
  totalScans: number;
  scans30d: number;
  leads: number;
  wonDeals: number;
  revenueCurrencies: ReadonlyArray<readonly [string, string]>;
} {
  let totalScans = 0;
  let scans30d = 0;
  let leads = 0;
  let wonDeals = 0;
  const seenUtm = new Set<string>();
  const revMap = new Map<string, ReturnType<typeof money>>();
  for (const item of items) {
    totalScans += item.totalScans;
    scans30d += item.scans30d;
    const utmKey = item.utmCampaign.trim().toLowerCase();
    if (seenUtm.has(utmKey)) continue;
    seenUtm.add(utmKey);
    leads += item.leadsCount;
    wonDeals += item.wonDealsCount;
    for (const rev of item.revenueByCurrency) {
      try {
        const prev = revMap.get(rev.currency) ?? money('0');
        revMap.set(rev.currency, prev.plus(money(rev.revenue)));
      } catch {
        // Ignore malformed revenue strings defensively.
      }
    }
  }
  return {
    totalScans,
    scans30d,
    leads,
    wonDeals,
    revenueCurrencies: Array.from(revMap.entries()).map(([currency, dec]) => [currency, toMoney(dec)] as const),
  };
}

/**
 * Generates a self-contained, zero-script, zero-external-request printable HTML document
 * for A6 packaging/thank-you cards or folded A5 counter table-tents.
 */
export function buildCampaignQrCardPrintHtml(input: CampaignQrCardPrintInput): string {
  const locale = input.locale === 'en' ? 'en' : 'vi';
  const format: CampaignQrPrintFormat = input.format === 'table_tent' ? 'table_tent' : 'a6';
  const accent = sanitizeAccentColor(input.accentColor ?? STANDEE_DEFAULT_ACCENT);

  const brand = cleanText(input.brandName) || 'Ludy';
  const campaignName = cleanText(input.campaignName) || (locale === 'en' ? 'Campaign QR' : 'Mã QR chiến dịch');
  const placementLabel = cleanText(input.placementLabel);
  const headline = cleanText(input.headline) || campaignName;
  const ctaText =
    cleanText(input.ctaText) ||
    (locale === 'en' ? 'Scan QR with your phone camera' : 'Quét mã QR bằng camera điện thoại');
  const displayUrl = sanitizeDisplayUrl(input.publicUrl);

  const encoded = safeQrSvgPath(input.publicUrl, 2);
  const qrPath = encoded.ok && SAFE_QR_PATH_RE.test(encoded.d) ? encoded.d : '';
  const qrViewBoxSize = encoded.ok && encoded.size > 0 && encoded.size <= 2000 ? encoded.size : 33;
  const qrPixelSize = format === 'table_tent' ? 230 : 186;

  const printTip =
    locale === 'en'
      ? 'Press Ctrl+P (Cmd+P on Mac) to print or save as PDF. Turn on Background graphics to keep brand colors.'
      : 'Nhấn Ctrl+P (hoặc Cmd+P trên Mac) để in hoặc lưu PDF. Bật Đồ họa nền (Background graphics) để giữ màu thương hiệu.';

  const foldGuide =
    locale === 'en' ? 'Fold along this line for counter table-tent' : 'Gấp theo đường nét đứt để dựng standee quầy';

  const scanHint =
    locale === 'en' ? 'Open phone camera or Zalo to scan' : 'Mở camera điện thoại hoặc Zalo để quét';

  const pageCss =
    format === 'table_tent'
      ? '@page { size: A5 portrait; margin: 10mm; }'
      : '@page { size: A6 portrait; margin: 8mm; }';

  const qrAria = escapeHtml(
    locale === 'en' ? `QR code for ${headline}` : `Mã QR cho ${headline}`,
  );

  const docTitle = escapeHtml(
    locale === 'en' ? `${campaignName} - Printable QR Card` : `${campaignName} - Thẻ QR in ấn`,
  );

  const foldBlock =
    format === 'table_tent'
      ? `<div class="fold-flap"><div class="fold-note">${escapeHtml(foldGuide)}</div></div>`
      : '';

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
      --accent: ${accent};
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
      line-height: 1.4;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .print-tip {
      max-width: 560px;
      margin: 0 auto 14px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-size: 12px;
      text-align: center;
    }
    .sheet {
      margin: 0 auto;
      background: var(--surface);
      border-radius: 14px;
      overflow: hidden;
      border: 1.5px solid var(--border);
      max-width: ${format === 'table_tent' ? '148mm' : '105mm'};
    }
    .fold-flap {
      padding: 18mm 12px 6mm;
      border-bottom: 1.5px dashed var(--border);
      text-align: center;
      background: var(--soft);
    }
    .fold-note {
      font-size: 11px;
      color: var(--muted);
      letter-spacing: 0.02em;
    }
    .card {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .accent-bar {
      width: 100%;
      height: 10px;
      background: var(--accent);
    }
    .card-inner {
      width: 100%;
      padding: ${format === 'table_tent' ? '18px 20px 18px' : '14px 16px 14px'};
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: ${format === 'table_tent' ? '12px' : '9px'};
    }
    .brand {
      font-size: ${format === 'table_tent' ? '15px' : '13px'};
      font-weight: 700;
      color: var(--accent);
    }
    .placement-pill {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid var(--accent);
      background: var(--soft);
      color: var(--accent);
      font-size: 11px;
      font-weight: 600;
    }
    .headline {
      margin: 0;
      font-size: ${format === 'table_tent' ? '22px' : '17px'};
      font-weight: 700;
      line-height: 1.25;
      color: var(--ink);
    }
    .cta {
      margin: 0;
      font-size: ${format === 'table_tent' ? '14px' : '12.5px'};
      color: var(--muted);
      max-width: 340px;
    }
    .qr-frame {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 10px;
      border-radius: 12px;
      border: 2px solid var(--accent);
      background: Canvas;
    }
    .scan-hint {
      margin: 0;
      font-size: 12px;
      font-weight: 500;
      color: var(--ink);
    }
    .card-footer {
      width: 100%;
      padding: 8px 14px 12px;
      border-top: 1px solid var(--border);
      background: var(--soft);
      font-size: 11px;
      color: var(--muted);
      word-break: break-all;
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
        max-width: none;
        margin: 0;
        border-radius: 0;
      }
    }
  </style>
</head>
<body>
  <div class="print-tip">${escapeHtml(printTip)}</div>
  <main class="sheet">
    ${foldBlock}
    <article class="card">
      <div class="accent-bar" aria-hidden="true"></div>
      <div class="card-inner">
        <div class="brand">${escapeHtml(brand)}</div>
        ${placementLabel ? `<div class="placement-pill">${escapeHtml(placementLabel)}</div>` : ''}
        <h1 class="headline">${escapeHtml(headline)}</h1>
        <p class="cta">${escapeHtml(ctaText)}</p>
        <div class="qr-frame">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qrViewBoxSize} ${qrViewBoxSize}" width="${qrPixelSize}" height="${qrPixelSize}" role="img" aria-label="${qrAria}" shape-rendering="crispEdges">
            <rect width="100%" height="100%" fill="${QR_BG_HEX}"/>
            <path d="${qrPath}" fill="${QR_FG_HEX}"/>
          </svg>
        </div>
        <p class="scan-hint">${escapeHtml(scanHint)}</p>
      </div>
      ${displayUrl ? `<footer class="card-footer">${escapeHtml(displayUrl)}</footer>` : ''}
    </article>
  </main>
</body>
</html>`;
}
