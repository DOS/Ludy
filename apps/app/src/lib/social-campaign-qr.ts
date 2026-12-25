// SPDX-License-Identifier: AGPL-3.0-only
// Pure local helpers for Offline-to-Online Campaign QR Studio (#12630, Wave H4):
// - Builds /q/<code> public URLs on the Ludy server origin.
// - Renders QR SVG & PNG locally via @ludy/l10n-vn (zero external QR SaaS URLs).
// - Builds CSP-safe printable HTML for A6 packaging cards and folded counter table-tents using
//   same-origin bundled app stylesheets (zero inline <style> or style="" attributes under style-src 'self').
import type { CampaignQrSummary } from '@ludy/kernel-contract';
import { money, qrPng, safeQrSvgPath, toMoney } from '@ludy/l10n-vn';
import { serverOrigin } from './api-base.ts';
import { sameOriginStylesheetHrefs } from './sign-completion-handoff.ts';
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
  /** Same-origin stylesheet URLs for blob: tab CSP (`style-src 'self'`). Auto-collected in browser if omitted. */
  readonly stylesheetHrefs?: readonly string[] | undefined;
  /** Optional origin override for filtering `stylesheetHrefs` in tests. */
  readonly origin?: string | null | undefined;
}

/** Collects same-origin bundled stylesheet links from the active document for CSP-safe blob: print tabs. */
export function collectSameOriginStylesheetHrefs(): string[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  const raw: string[] = [];
  for (const link of document.querySelectorAll('link[rel="stylesheet"][href]')) {
    const href = link.getAttribute('href');
    if (href) raw.push(href);
  }
  return sameOriginStylesheetHrefs(raw, window.location?.origin);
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
 * Generates a CSP-safe, zero-script, zero-inline-style printable HTML document
 * for A6 packaging/thank-you cards or folded A5 counter table-tents.
 * Styling comes strictly from same-origin bundled app stylesheets (`style-src 'self'`),
 * with named `@page` rules in `styles.css` and SVG presentation attributes for brand accents.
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

  const qrAria = escapeHtml(
    locale === 'en' ? `QR code for ${headline}` : `Mã QR cho ${headline}`,
  );

  const docTitle = escapeHtml(
    locale === 'en' ? `${campaignName} - Printable QR Card` : `${campaignName} - Thẻ QR in ấn`,
  );

  const origin = input.origin ?? (typeof window === 'undefined' ? null : window.location?.origin ?? null);
  const stylesheets =
    input.stylesheetHrefs !== undefined
      ? sameOriginStylesheetHrefs(input.stylesheetHrefs, origin)
      : collectSameOriginStylesheetHrefs();
  const stylesheetLinks = stylesheets
    .map((href) => `  <link rel="stylesheet" href="${escapeHtml(href)}" />`)
    .join('\n');

  const sheetClass = format === 'table_tent' ? 'campaign-qr-sheet-table-tent' : 'campaign-qr-sheet-a6';
  const innerSpacing = format === 'table_tent' ? 'gap-3 px-5 py-4.5' : 'gap-2.5 px-4 py-3.5';
  const brandSize = format === 'table_tent' ? 'text-base' : 'text-sm';
  const headlineSize = format === 'table_tent' ? 'text-2xl' : 'text-lg';
  const ctaSize = format === 'table_tent' ? 'text-sm' : 'text-xs';

  const foldBlock =
    format === 'table_tent'
      ? `<div class="border-b-2 border-dashed border-border bg-muted/40 px-3 pt-16 pb-6 text-center"><div class="text-[11px] tracking-wide text-muted-foreground">${escapeHtml(foldGuide)}</div></div>`
      : '';

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${docTitle}</title>
${stylesheetLinks}
</head>
<body class="campaign-qr-print-body m-0 min-h-screen bg-muted/40 p-4 font-sans text-sm leading-snug text-foreground antialiased">
  <div class="campaign-qr-print-tip mx-auto mb-3.5 max-w-xl rounded-xl border border-border bg-background px-3.5 py-2.5 text-center text-xs text-muted-foreground print:hidden">${escapeHtml(printTip)}</div>
  <main class="${sheetClass} mx-auto overflow-hidden rounded-2xl border border-border bg-background shadow-xs">
    ${foldBlock}
    <article class="flex break-inside-avoid flex-col items-center text-center">
      <svg class="block h-2.5 w-full" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
        <rect width="100" height="4" fill="${accent}" />
      </svg>
      <div class="flex w-full flex-col items-center ${innerSpacing}">
        <div class="${brandSize} font-bold text-primary">${escapeHtml(brand)}</div>
        ${placementLabel ? `<div class="inline-block rounded-full border border-primary/40 bg-muted/40 px-2.5 py-0.5 text-[11px] font-semibold text-primary">${escapeHtml(placementLabel)}</div>` : ''}
        <h1 class="m-0 ${headlineSize} font-bold leading-tight text-foreground">${escapeHtml(headline)}</h1>
        <p class="m-0 max-w-xs ${ctaSize} text-muted-foreground">${escapeHtml(ctaText)}</p>
        <div class="inline-flex items-center justify-center rounded-xl border-2 border-primary bg-image-surface p-2.5">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qrViewBoxSize} ${qrViewBoxSize}" width="${qrPixelSize}" height="${qrPixelSize}" role="img" aria-label="${qrAria}" shape-rendering="crispEdges">
            <rect width="100%" height="100%" fill="${QR_BG_HEX}"/>
            <path d="${qrPath}" fill="${QR_FG_HEX}"/>
          </svg>
        </div>
        <p class="m-0 text-xs font-medium text-foreground">${escapeHtml(scanHint)}</p>
      </div>
      ${displayUrl ? `<footer class="w-full break-all border-t border-border bg-muted/40 px-3.5 py-2.5 text-[11px] text-muted-foreground">${escapeHtml(displayUrl)}</footer>` : ''}
    </article>
  </main>
</body>
</html>`;
}
