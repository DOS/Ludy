// SPDX-License-Identifier: AGPL-3.0-only
// Printable A4/A5 Desk Standee QR Poster modal for public signing links (#12697).
// 100% deterministic, offline SVG QR rendering, zero scripts in print HTML, zero secret token text leak.
import { useEffect, useId, useMemo, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { sameOriginStylesheetHrefs } from '../../lib/sign-completion-handoff.ts';
import {
  escapeHtml,
  sanitizeAccentColor,
  sanitizeCampaignSlug,
  sanitizeDisplayUrl,
} from '../../lib/sign-standee-kit.ts';
import { toast } from '../../lib/toast.ts';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

export type StandeePosterSize = 'a4' | 'a5';
export type StandeePosterLocale = 'vi' | 'en';
export type StandeePosterLinkSource = 'direct' | 'public_hub';

const HASH_CHAR = String.fromCharCode(35);
const QR_BG_HEX = `${HASH_CHAR}ffffff`;
const QR_FG_HEX = `${HASH_CHAR}000000`;
const CONTROL_CHARS_RE = /[\p{Cc}\p{Cf}]/gu;
const SAFE_QR_PATH_RE = /^[MmHhVvLlZz0-9.,\s-]+$/;

function sanitizeLine(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** Returns short 3-step desk standee instructions in Vietnamese or English. */
export function getStandeePosterInstructions(
  locale: StandeePosterLocale,
): readonly [string, string, string] {
  if (locale === 'en') {
    return [
      '1. Open your phone camera',
      '2. Scan the QR code and enter your details',
      '3. Sign directly and receive your sealed copy',
    ];
  }
  return [
    '1. Mở camera điện thoại hoặc Zalo',
    '2. Quét mã QR và điền thông tin người ký',
    '3. Ký trực tiếp và nhận bản đã niêm phong',
  ];
}

/**
 * Formats a safe, openable, token-free short fallback link for printing on a counter standee.
 * Returns empty string for fragment-token direct links (/-/sign/d#<token>) because stripping
 * the token produces a dead URL that customers cannot open by typing.
 */
export function formatStandeeFallbackLink(rawUrl: string | null | undefined): string {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned || cleaned.includes('#')) return '';

  const safeUrl = sanitizeDisplayUrl(cleaned);
  if (!safeUrl) return '';

  try {
    const parsed = new URL(safeUrl);
    if (parsed.pathname === '/-/sign/d' || parsed.pathname === '/-/sign/d/') {
      return '';
    }
  } catch {
    if (safeUrl === '/-/sign/d' || safeUrl === '/-/sign/d/') {
      return '';
    }
  }

  return safeUrl.replace(/^https?:\/\//i, '');
}

export interface QrStandeePosterHtmlInput {
  companyName?: string | null | undefined;
  documentTitle: string;
  signingUrl: string;
  fallbackUrl?: string | null | undefined;
  qrSvgPath: string;
  qrViewBoxSize: number;
  paperSize: StandeePosterSize;
  locale: StandeePosterLocale;
  accentColor?: string | null | undefined;
  deskNote?: string | null | undefined;
  /** Same-origin stylesheet URLs filtered with sameOriginStylesheetHrefs for blob: tab CSP support. */
  stylesheetHrefs?: readonly string[] | undefined;
  /** Include inline <style> block for standalone downloaded HTML files (omitted for CSP-strict blob: tabs when stylesheetHrefs are linked). */
  includeInlineStyle?: boolean | undefined;
}

function currentStylesheetHrefs(): string[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  const origin = window.location?.origin;
  if (!origin || typeof document.querySelectorAll !== 'function') return [];
  try {
    const links = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
    const hrefs = links
      .map((link) => link.href || link.getAttribute('href') || '')
      .filter((href): href is string => href.length > 0);
    return sameOriginStylesheetHrefs(hrefs, origin);
  } catch {
    return [];
  }
}

/**
 * Generates a self-contained, zero-script, 1-page printable A4 or A5 desk standee HTML document.
 * In blob: tabs (which inherit style-src 'self' with no 'unsafe-inline'), styling is provided by
 * same-origin app stylesheet links plus Tailwind utility classes and named @page rules in styles.css.
 * Downloaded offline HTML files include an inline <style> fallback.
 */
export function buildQrStandeePosterHtml(input: QrStandeePosterHtmlInput): string {
  const locale: StandeePosterLocale = input.locale === 'en' ? 'en' : 'vi';
  const paperSize: StandeePosterSize = input.paperSize === 'a4' ? 'a4' : 'a5';
  const safeAccent = sanitizeAccentColor(input.accentColor);
  const company = sanitizeLine(input.companyName) || 'Ludy';
  const docTitle =
    sanitizeLine(input.documentTitle) ||
    (locale === 'en' ? 'Public signing form' : 'Biểu mẫu ký trực tiếp');
  const deskNote = sanitizeLine(input.deskNote);
  const fallbackLink = formatStandeeFallbackLink(input.fallbackUrl ?? input.signingUrl);
  const instructions = getStandeePosterInstructions(locale);
  const stylesheetHrefs = (input.stylesheetHrefs ?? []).filter((href) => /^https?:\/\//i.test(href));
  const includeInlineStyle = input.includeInlineStyle ?? stylesheetHrefs.length === 0;

  const safePath = SAFE_QR_PATH_RE.test(input.qrSvgPath) ? input.qrSvgPath : '';
  const safeViewBoxSize =
    Number.isInteger(input.qrViewBoxSize) && input.qrViewBoxSize > 0 && input.qrViewBoxSize <= 2000
      ? input.qrViewBoxSize
      : 33;

  const isA4 = paperSize === 'a4';
  const pageCss = isA4
    ? '@page { size: A4 portrait; margin: 12mm; }'
    : '@page { size: A5 portrait; margin: 8mm; }';
  const qrPx = isA4 ? 296 : 204;

  const subtitle =
    locale === 'en'
      ? 'Scan with your phone to review and sign on the spot'
      : 'Quét mã bằng điện thoại để xem và ký ngay tại quầy';
  const fallbackLabel = locale === 'en' ? 'Or open:' : 'Hoặc mở nhanh:';
  const staffHelpText =
    locale === 'en'
      ? 'Cannot scan? Ask counter staff to share the signing link.'
      : 'Không quét được mã? Nhờ nhân viên quầy gửi liên kết ký.';
  const printTip =
    locale === 'en'
      ? 'Press Ctrl+P (or Cmd+P on Mac) to print 1 clean page. Enable background graphics for brand accent.'
      : 'Nhấn Ctrl+P (hoặc Cmd+P trên Mac) để in gọn 1 trang. Bật Đồ họa nền để giữ màu thương hiệu.';
  const qrAria =
    locale === 'en'
      ? `Scannable QR code for ${docTitle}`
      : `Mã QR để ký ${docTitle}`;
  const htmlTitle =
    locale === 'en'
      ? `${docTitle} - ${paperSize.toUpperCase()} QR Standee`
      : `${docTitle} - Standee QR ${paperSize.toUpperCase()}`;

  const linkTags = stylesheetHrefs
    .map((href) => `  <link rel="stylesheet" href="${escapeHtml(href)}" />`)
    .join('\n');

  const inlineStyleBlock = includeInlineStyle
    ? `  <style>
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
    html, body {
      margin: 0;
      padding: 0;
      background: var(--soft);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    body {
      padding: 16px;
    }
    .sign-standee-print-tip {
      max-width: ${isA4 ? '186mm' : '132mm'};
      margin: 0 auto 14px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-size: 13px;
      text-align: center;
    }
    .poster-page {
      width: 100%;
      max-width: ${isA4 ? '186mm' : '132mm'};
      min-height: ${isA4 ? '268mm' : '190mm'};
      max-height: ${isA4 ? '272mm' : '194mm'};
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: ${isA4 ? '16px' : '12px'};
      overflow: hidden;
      text-align: center;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .accent-bar {
      display: block;
      height: ${isA4 ? '14px' : '10px'};
      width: 100%;
      flex-shrink: 0;
    }
    .poster-header {
      padding: ${isA4 ? '24px 28px 8px' : '14px 18px 6px'};
    }
    .company-name {
      margin: 0;
      font-size: ${isA4 ? '20px' : '15px'};
      font-weight: 700;
      letter-spacing: 0.02em;
      color: var(--accent);
    }
    .poster-body {
      padding: ${isA4 ? '8px 32px 18px' : '6px 18px 12px'};
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: ${isA4 ? '16px' : '10px'};
    }
    .doc-title {
      margin: 0;
      font-size: ${isA4 ? '30px' : '20px'};
      font-weight: 800;
      line-height: 1.2;
      color: var(--ink);
      text-wrap: balance;
    }
    .subtitle {
      margin: 0;
      max-width: ${isA4 ? '480px' : '320px'};
      font-size: ${isA4 ? '16px' : '13px'};
      line-height: 1.4;
      color: var(--muted);
    }
    .qr-frame {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: ${isA4 ? '16px' : '10px'};
      border: 2.5px solid var(--accent);
      border-radius: ${isA4 ? '18px' : '14px'};
      background: ${QR_BG_HEX};
    }
    .steps {
      margin: 0;
      padding: ${isA4 ? '14px 20px' : '10px 14px'};
      list-style: none;
      width: 100%;
      max-width: ${isA4 ? '460px' : '320px'};
      border-radius: 12px;
      background: var(--soft);
      border: 1px solid var(--border);
      text-align: left;
      display: flex;
      flex-direction: column;
      gap: ${isA4 ? '8px' : '5px'};
      font-size: ${isA4 ? '16px' : '13px'};
      line-height: 1.35;
      color: var(--ink);
    }
    .poster-footer {
      padding: ${isA4 ? '14px 24px 18px' : '10px 16px 12px'};
      border-top: 1px solid var(--border);
      background: var(--soft);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .fallback-link {
      font-size: ${isA4 ? '14px' : '12px'};
      font-weight: 600;
      color: var(--ink);
      word-break: break-all;
    }
    .fallback-label {
      color: var(--muted);
      font-weight: 500;
      margin-right: 6px;
    }
    .desk-note {
      font-size: ${isA4 ? '13px' : '11px'};
      color: var(--muted);
    }
    @media print {
      body {
        padding: 0;
        background: Canvas;
      }
      .sign-standee-print-tip {
        display: none;
      }
      .poster-page {
        max-width: none;
        min-height: 0;
        height: ${isA4 ? '270mm' : '192mm'};
        max-height: ${isA4 ? '270mm' : '192mm'};
        border-radius: 0;
      }
    }
  </style>`
    : '';

  const posterSizeClass = isA4 ? 'sign-standee-poster-a4 max-w-[186mm]' : 'sign-standee-poster-a5 max-w-[132mm]';
  const tipWidthClass = isA4 ? 'max-w-[186mm]' : 'max-w-[132mm]';
  const accentBarClass = isA4 ? 'accent-bar block h-3.5 w-full shrink-0' : 'accent-bar block h-2.5 w-full shrink-0';
  const titleClass = isA4
    ? 'doc-title m-0 text-3xl font-extrabold leading-tight text-foreground'
    : 'doc-title m-0 text-xl font-extrabold leading-tight text-foreground';
  const stepsClass = isA4
    ? 'steps m-0 flex w-full max-w-md list-none flex-col gap-2 rounded-xl border border-border bg-muted/40 px-5 py-3.5 text-left text-base text-foreground'
    : 'steps m-0 flex w-full max-w-xs list-none flex-col gap-1.5 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-left text-xs text-foreground';

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(htmlTitle)}</title>
${linkTags ? `${linkTags}\n` : ''}${inlineStyleBlock ? `${inlineStyleBlock}\n` : ''}</head>
<body class="m-0 bg-muted/30 p-4 text-foreground antialiased print:bg-background print:p-0">
  <div class="sign-standee-print-tip ${tipWidthClass} mx-auto mb-3.5 rounded-lg border border-border bg-card px-4 py-2.5 text-center text-xs text-muted-foreground print:hidden">${escapeHtml(printTip)}</div>
  <main class="poster-page ${posterSizeClass} mx-auto flex w-full flex-col justify-between overflow-hidden rounded-2xl border border-border bg-card text-center print:max-w-none print:rounded-none" data-paper-size="${paperSize}">
    <svg class="${accentBarClass}" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
      <rect width="100" height="4" fill="${safeAccent}"/>
    </svg>
    <header class="poster-header px-6 pt-5 pb-2">
      <p class="company-name m-0 text-base font-bold tracking-wide text-foreground">${escapeHtml(company)}</p>
    </header>
    <section class="poster-body flex flex-col items-center gap-3 px-6 py-3">
      <h1 class="${titleClass}">${escapeHtml(docTitle)}</h1>
      <p class="subtitle m-0 max-w-md text-sm text-muted-foreground">${escapeHtml(subtitle)}</p>
      <div class="qr-frame inline-flex items-center justify-center rounded-2xl border-2 border-border bg-image-surface p-3">
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${safeViewBoxSize} ${safeViewBoxSize}" width="${qrPx}" height="${qrPx}" role="img" aria-label="${escapeHtml(qrAria)}" shape-rendering="crispEdges">
          <rect width="100%" height="100%" fill="${QR_BG_HEX}" stroke="${safeAccent}" stroke-width="0.4"/>
          <path d="${safePath}" fill="${QR_FG_HEX}"/>
        </svg>
      </div>
      <ol class="${stepsClass}">
        ${instructions.map((step) => `<li>${escapeHtml(step)}</li>`).join('\n        ')}
      </ol>
    </section>
    <footer class="poster-footer flex flex-col gap-1 border-t border-border bg-muted/30 px-5 py-3">
      ${
        fallbackLink
          ? `<div class="fallback-link break-all text-xs font-semibold text-foreground"><span class="fallback-label mr-1.5 font-medium text-muted-foreground">${escapeHtml(fallbackLabel)}</span>${escapeHtml(fallbackLink)}</div>`
          : `<div class="desk-note text-xs text-muted-foreground">${escapeHtml(staffHelpText)}</div>`
      }
      ${deskNote ? `<div class="desk-note text-xs text-muted-foreground">${escapeHtml(deskNote)}</div>` : ''}
    </footer>
  </main>
</body>
</html>`;
}

export interface QrStandeePosterModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  documentTitle: string;
  companyName?: string | null | undefined;
  accentColor?: string | null | undefined;
  publicHubUrl?: string | null | undefined;
  directUrl?: string | null | undefined;
  defaultSize?: StandeePosterSize | undefined;
  triggerRef?: RefObject<HTMLElement | null> | undefined;
  onPrintHtml?: ((html: string, paperSize: StandeePosterSize) => void) | undefined;
}

function resolveInitialSource(
  directUrl: string | null | undefined,
  publicHubUrl: string | null | undefined,
): StandeePosterLinkSource {
  return directUrl ? 'direct' : publicHubUrl ? 'public_hub' : 'direct';
}

export function QrStandeePosterModal({
  open,
  onOpenChange,
  documentTitle,
  companyName,
  accentColor,
  publicHubUrl,
  directUrl,
  defaultSize = 'a5',
  triggerRef,
  onPrintHtml,
}: QrStandeePosterModalProps) {
  const t = useTranslations('sign.standeePoster');
  const common = useTranslations('common');
  const appLocale = useLocale();
  const initialLocale: StandeePosterLocale = appLocale === 'en' ? 'en' : 'vi';

  const noteInputId = useId();
  const [paperSize, setPaperSize] = useState<StandeePosterSize>(defaultSize);
  const [posterLocale, setPosterLocale] = useState<StandeePosterLocale>(initialLocale);
  const [linkSource, setLinkSource] = useState<StandeePosterLinkSource>(() =>
    resolveInitialSource(directUrl, publicHubUrl),
  );
  const [deskNote, setDeskNote] = useState('');

  useEffect(() => {
    setLinkSource((prev) => {
      if (prev === 'direct' && !directUrl && publicHubUrl) return 'public_hub';
      if (prev === 'public_hub' && !publicHubUrl && directUrl) return 'direct';
      return prev;
    });
  }, [directUrl, publicHubUrl]);

  const effectiveSource: StandeePosterLinkSource =
    linkSource === 'direct' && directUrl
      ? 'direct'
      : linkSource === 'public_hub' && publicHubUrl
        ? 'public_hub'
        : directUrl
          ? 'direct'
          : 'public_hub';

  const activeUrl = effectiveSource === 'direct' ? (directUrl ?? '') : (publicHubUrl ?? '');
  const safeAccent = sanitizeAccentColor(accentColor);
  const fallbackLink = useMemo(
    () => formatStandeeFallbackLink(publicHubUrl ?? activeUrl),
    [publicHubUrl, activeUrl],
  );
  const instructions = useMemo(() => getStandeePosterInstructions(posterLocale), [posterLocale]);
  const qr = useMemo(
    () => (open && activeUrl ? safeQrSvgPath(activeUrl, SIGN_QR_QUIET_ZONE) : null),
    [open, activeUrl],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen && triggerRef?.current?.isConnected) {
      const target = triggerRef.current;
      window.setTimeout(() => {
        if (target.isConnected) target.focus();
      }, 0);
    }
  };

  if (!open) return null;

  const hasBothLinks = Boolean(directUrl && publicHubUrl);
  const displayCompany = companyName?.trim() || 'Ludy';
  const fileSlug = sanitizeCampaignSlug(documentTitle) || 'ludy-standee';

  const handlePrint = () => {
    if (!qr?.ok || !activeUrl) return;

    const stylesheetHrefs = currentStylesheetHrefs();
    const baseInput: QrStandeePosterHtmlInput = {
      companyName: displayCompany,
      documentTitle,
      signingUrl: activeUrl,
      fallbackUrl: publicHubUrl ?? null,
      qrSvgPath: qr.d,
      qrViewBoxSize: qr.size,
      paperSize,
      locale: posterLocale,
      accentColor: safeAccent,
      deskNote: deskNote.trim() || null,
    };

    if (onPrintHtml) {
      const html = buildQrStandeePosterHtml({
        ...baseInput,
        stylesheetHrefs,
        includeInlineStyle: stylesheetHrefs.length === 0,
      });
      onPrintHtml(html, paperSize);
      return;
    }

    if (typeof window === 'undefined' || typeof URL === 'undefined') return;

    const win = window.open('', '_blank');
    if (win) {
      const tabHtml = buildQrStandeePosterHtml({
        ...baseInput,
        stylesheetHrefs,
        includeInlineStyle: stylesheetHrefs.length === 0,
      });
      const tabBlob = new Blob([tabHtml], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(tabBlob);
      try {
        win.opener = null;
      } catch {
        // Ignore when opener is read-only in restricted environments.
      }
      win.location.replace(blobUrl);
      setTimeout(() => {
        URL.revokeObjectURL(blobUrl);
      }, 60_000);
      toast(t('printOpenedToast', { size: paperSize.toUpperCase() }), 'success');
      return;
    }

    const downloadHtml = buildQrStandeePosterHtml({
      ...baseInput,
      includeInlineStyle: true,
    });
    const downloadBlob = new Blob([downloadHtml], { type: 'text/html;charset=utf-8' });
    const downloadUrl = URL.createObjectURL(downloadBlob);
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = `ludy-standee-${paperSize}-${fileSlug}.html`;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.parentNode?.removeChild(anchor);
    setTimeout(() => {
      URL.revokeObjectURL(downloadUrl);
    }, 1000);
    toast(t('printFallbackToast'), 'success');
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        closeLabel={common('close')}
        finalFocus={triggerRef}
        data-testid="qr-standee-poster-modal"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(240px,280px)]">
          <div className="min-w-0 space-y-4">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('sizeLabel')}</p>
              <div
                className="grid grid-cols-2 gap-2"
                role="group"
                aria-label={t('sizeLabel')}
                data-testid="qr-standee-size-group"
              >
                <Button
                  type="button"
                  variant={paperSize === 'a5' ? 'default' : 'outline'}
                  className="min-h-11 w-full"
                  aria-pressed={paperSize === 'a5'}
                  onClick={() => setPaperSize('a5')}
                  data-testid="qr-standee-size-a5-btn"
                >
                  {t('sizeA5')}
                </Button>
                <Button
                  type="button"
                  variant={paperSize === 'a4' ? 'default' : 'outline'}
                  className="min-h-11 w-full"
                  aria-pressed={paperSize === 'a4'}
                  onClick={() => setPaperSize('a4')}
                  data-testid="qr-standee-size-a4-btn"
                >
                  {t('sizeA4')}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {paperSize === 'a4' ? t('sizeA4Hint') : t('sizeA5Hint')}
              </p>
            </div>

            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('languageLabel')}</p>
              <div
                className="grid grid-cols-2 gap-2"
                role="group"
                aria-label={t('languageLabel')}
                data-testid="qr-standee-locale-group"
              >
                <Button
                  type="button"
                  variant={posterLocale === 'vi' ? 'default' : 'outline'}
                  className="min-h-11 w-full"
                  aria-pressed={posterLocale === 'vi'}
                  onClick={() => setPosterLocale('vi')}
                  data-testid="qr-standee-locale-vi-btn"
                >
                  {t('languageVi')}
                </Button>
                <Button
                  type="button"
                  variant={posterLocale === 'en' ? 'default' : 'outline'}
                  className="min-h-11 w-full"
                  aria-pressed={posterLocale === 'en'}
                  onClick={() => setPosterLocale('en')}
                  data-testid="qr-standee-locale-en-btn"
                >
                  {t('languageEn')}
                </Button>
              </div>
            </div>

            {hasBothLinks ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-foreground">{t('linkSourceLabel')}</p>
                <div
                  className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                  role="group"
                  aria-label={t('linkSourceLabel')}
                  data-testid="qr-standee-source-group"
                >
                  <Button
                    type="button"
                    variant={effectiveSource === 'direct' ? 'default' : 'outline'}
                    className="min-h-11 w-full"
                    aria-pressed={effectiveSource === 'direct'}
                    onClick={() => setLinkSource('direct')}
                    data-testid="qr-standee-source-direct-btn"
                  >
                    {t('sourceDirect')}
                  </Button>
                  <Button
                    type="button"
                    variant={effectiveSource === 'public_hub' ? 'default' : 'outline'}
                    className="min-h-11 w-full"
                    aria-pressed={effectiveSource === 'public_hub'}
                    onClick={() => setLinkSource('public_hub')}
                    data-testid="qr-standee-source-hub-btn"
                  >
                    {t('sourcePublicHub')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="secondary" data-testid="qr-standee-source-badge">
                  {effectiveSource === 'direct' ? t('sourceDirect') : t('sourcePublicHub')}
                </Badge>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={noteInputId} className="text-xs">
                {t('deskNoteLabel')}
              </Label>
              <Input
                id={noteInputId}
                value={deskNote}
                maxLength={120}
                onChange={(e) => setDeskNote(e.target.value)}
                placeholder={t('deskNotePlaceholder')}
                className="min-h-11"
                data-testid="qr-standee-note-input"
              />
            </div>

            <p className="text-xs text-muted-foreground">{t('safeLinkNotice')}</p>
          </div>

          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{t('previewHeading')}</p>
              <Badge variant="outline" data-testid="qr-standee-size-badge">
                {paperSize.toUpperCase()}
              </Badge>
            </div>

            <div
              className="mx-auto flex w-full max-w-[280px] flex-col justify-between overflow-hidden rounded-xl border border-border bg-card text-center shadow-xs"
              data-testid="qr-standee-poster-preview"
              data-paper-size={paperSize}
              data-poster-locale={posterLocale}
            >
              <div
                className={paperSize === 'a4' ? 'h-3 w-full' : 'h-2 w-full'}
                style={{ backgroundColor: safeAccent }}
                aria-hidden="true"
              />

              <div className="space-y-2.5 p-3.5">
                <p
                  className="text-xs font-bold tracking-wide text-foreground [overflow-wrap:anywhere]"
                  data-testid="qr-standee-preview-company"
                >
                  {displayCompany}
                </p>

                <p
                  className="line-clamp-2 text-sm font-bold text-foreground [overflow-wrap:anywhere]"
                  data-testid="qr-standee-preview-title"
                >
                  {documentTitle}
                </p>

                {qr?.ok ? (
                  <div
                    className="mx-auto flex w-fit items-center justify-center rounded-xl border-2 bg-image-surface p-2.5 text-foreground dark:text-background"
                    style={{ borderColor: safeAccent }}
                    data-testid="qr-standee-preview-qr-wrap"
                  >
                    <svg
                      viewBox={qr.viewBox}
                      className={paperSize === 'a4' ? 'h-40 w-40' : 'h-32 w-32'}
                      role="img"
                      aria-label={t('qrImageAria', { title: documentTitle })}
                      shapeRendering="crispEdges"
                      data-testid="qr-standee-preview-svg"
                    >
                      <path d={qr.d} fill="currentColor" />
                    </svg>
                  </div>
                ) : (
                  <Alert variant="destructive" data-testid="qr-standee-qr-error">
                    <AlertDescription className="text-xs">{t('qrUnavailableError')}</AlertDescription>
                  </Alert>
                )}

                <ol
                  className="space-y-1 rounded-lg border border-border bg-muted/40 p-2.5 text-left text-xs text-foreground"
                  data-testid="qr-standee-preview-steps"
                >
                  {instructions.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
              </div>

              <div className="space-y-1 border-t border-border bg-muted/30 px-3 py-2">
                {fallbackLink ? (
                  <p
                    className="break-all font-mono text-xs text-muted-foreground"
                    data-testid="qr-standee-preview-fallback-link"
                  >
                    {fallbackLink}
                  </p>
                ) : (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="qr-standee-preview-staff-help"
                  >
                    {t('staffHelpFallback')}
                  </p>
                )}
                {deskNote.trim() ? (
                  <p
                    className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                    data-testid="qr-standee-preview-note"
                  >
                    {deskNote.trim()}
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => handleOpenChange(false)}
            data-testid="qr-standee-close-btn"
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            disabled={!qr?.ok}
            onClick={handlePrint}
            data-testid="qr-standee-print-btn"
          >
            {t('printButton', { size: paperSize.toUpperCase() })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
