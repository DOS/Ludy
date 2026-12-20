// SPDX-License-Identifier: AGPL-3.0-only
// Zero-dependency pure-TS WinAnsi PDF 1.4 primitives: ASCII/VN diacritic normalizer,
// tag-injection neutralization, line wrapping, automatic A4 pagination, dual-party
// signature-block orphan guard, and deterministic xref/trailer assembly.

export interface PdfTextDraw {
  x: number;
  y: number;
  size: number;
  bold?: boolean;
  text: string;
}

export interface PdfLineOptions {
  x?: number;
  size?: number;
  bold?: boolean;
  gapAfter?: number;
  maxChars?: number;
}

export interface PdfLineComposer {
  pages: PdfTextDraw[][];
  getCurrentPage: () => PdfTextDraw[];
  getY: () => number;
  adjustY: (delta: number) => void;
  startNewPage: () => void;
  addLine: (text: string, opts?: PdfLineOptions) => void;
}

export interface PdfDualSignatureBlockOptions {
  leftHeading: string;
  leftSubtitle: string;
  leftCaption: string;
  rightHeading: string;
  rightSubtitle: string;
  rightCaption: string;
}

export const PDF_PAGE_TOP_Y = 790;
export const PDF_PAGE_BOTTOM_Y = 62;
const PDF_SIGNATURE_COLUMN_MAX_CHARS = 36;

export function stripUnsafePdfControlChars(raw: string): string {
  let wellFormed = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        wellFormed += raw.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      wellFormed += raw[i];
    }
  }
  let cleaned = '';
  for (const ch of wellFormed.normalize('NFC')) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      cleaned += ' ';
      continue;
    }
    cleaned += ch;
  }
  return cleaned
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toPdfAsciiText(input: string): string {
  return input
    .replace(/₫/g, 'VND')
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function neutralizePdfTagBraces(value: string): string {
  return value.replace(/\{{2,}|\}{2,}/g, (run) => run.split('').join(' '));
}

export function sanitizePdfUserText(raw: string, fallback = ''): string {
  const ascii = neutralizePdfTagBraces(toPdfAsciiText(raw))
    .replace(/\s+/g, ' ')
    .trim();
  if (ascii) return ascii;
  const trimmed = stripUnsafePdfControlChars(raw);
  const safeFallback = neutralizePdfTagBraces(toPdfAsciiText(fallback))
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed) return safeFallback;
  const codePointFallback = neutralizePdfTagBraces(
    Array.from(trimmed)
      .slice(0, 32)
      .map((ch) => {
        const cp = ch.codePointAt(0) ?? 0;
        return cp >= 0x20 && cp <= 0x7e ? ch : `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
      })
      .join(' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return codePointFallback || safeFallback;
}

function escapePdfLiteral(ascii: string): string {
  return ascii.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function wrapPdfTextLines(raw: string, maxChars: number): string[] {
  const clean = neutralizePdfTagBraces(toPdfAsciiText(raw))
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [''];
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    let remaining = word;
    while (remaining.length > maxChars) {
      if (current) {
        lines.push(current);
        current = '';
      }
      lines.push(remaining.slice(0, maxChars));
      remaining = remaining.slice(maxChars);
    }
    if (!remaining) continue;
    if (!current) {
      current = remaining;
    } else if (current.length + 1 + remaining.length <= maxChars) {
      current = `${current} ${remaining}`;
    } else {
      lines.push(current);
      current = remaining;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function createPdfLineComposer(): PdfLineComposer {
  const pages: PdfTextDraw[][] = [[]];
  let currentPage = pages[0]!;
  let y = PDF_PAGE_TOP_Y;

  const startNewPage = () => {
    currentPage = [];
    pages.push(currentPage);
    y = PDF_PAGE_TOP_Y;
  };

  const addLine = (text: string, opts: PdfLineOptions = {}) => {
    const x = opts.x ?? 52;
    const size = opts.size ?? 10;
    const maxChars = opts.maxChars ?? 84;
    const wrapped = wrapPdfTextLines(text, maxChars);
    for (const segment of wrapped) {
      if (y < PDF_PAGE_BOTTOM_Y + size) {
        startNewPage();
      }
      currentPage.push({ x, y, size, ...(opts.bold ? { bold: true } : {}), text: segment });
      y -= size + 4;
    }
    if (opts.gapAfter) {
      y -= opts.gapAfter;
    }
  };

  return {
    pages,
    getCurrentPage: () => currentPage,
    getY: () => y,
    adjustY: (delta: number) => {
      y += delta;
    },
    startNewPage,
    addLine,
  };
}

/**
 * Appends a two-column Party B (r1) / Party A (r2) signature block with {{signature, r1}},
 * {{date, r1}}, and {{signature, r2}} anchor tags, automatically starting a new A4 page when
 * the remaining vertical space cannot fit the entire block cleanly.
 */
export function appendDualPartySignatureBlock(
  composer: PdfLineComposer,
  opts: PdfDualSignatureBlockOptions,
): void {
  const leftHeading = sanitizePdfUserText(opts.leftHeading, 'PARTY B');
  const leftSubtitle = sanitizePdfUserText(opts.leftSubtitle);
  const rightHeading = sanitizePdfUserText(opts.rightHeading, 'PARTY A');
  const rightSubtitle = sanitizePdfUserText(opts.rightSubtitle);

  const leftCaptionLines = wrapPdfTextLines(opts.leftCaption, PDF_SIGNATURE_COLUMN_MAX_CHARS);
  const rightCaptionLines = wrapPdfTextLines(opts.rightCaption, PDF_SIGNATURE_COLUMN_MAX_CHARS);
  const maxCaptionLines = Math.max(leftCaptionLines.length, rightCaptionLines.length);
  const requiredSigHeight = 110 + maxCaptionLines * 13;

  // Break onto a fresh page whenever remaining space cannot hold the full signature block cleanly.
  if (composer.getY() - 10 - requiredSigHeight < PDF_PAGE_BOTTOM_Y) {
    composer.startNewPage();
  }
  const currentPage = composer.getCurrentPage();
  const sigTopY = composer.getY() - 10;

  currentPage.push({ x: 72, y: sigTopY, size: 10.5, bold: true, text: leftHeading });
  if (leftSubtitle) {
    currentPage.push({ x: 72, y: sigTopY - 14, size: 9, text: leftSubtitle });
  }
  currentPage.push({ x: 72, y: sigTopY - 52, size: 9, text: '{{signature, r1}}' });
  currentPage.push({ x: 72, y: sigTopY - 82, size: 8.5, text: '{{date, r1}}' });
  leftCaptionLines.forEach((line, idx) => {
    currentPage.push({ x: 72, y: sigTopY - 104 - idx * 13, size: 9.5, text: line });
  });

  currentPage.push({ x: 335, y: sigTopY, size: 10.5, bold: true, text: rightHeading });
  if (rightSubtitle) {
    currentPage.push({ x: 335, y: sigTopY - 14, size: 9, text: rightSubtitle });
  }
  currentPage.push({ x: 335, y: sigTopY - 52, size: 9, text: '{{signature, r2}}' });
  rightCaptionLines.forEach((line, idx) => {
    currentPage.push({ x: 335, y: sigTopY - 104 - idx * 13, size: 9.5, text: line });
  });
}

export function assembleSimplePdfBytes(pages: readonly (readonly PdfTextDraw[])[]): Uint8Array {
  const encoder = new TextEncoder();
  const pageObjIds = pages.map((_, idx) => 5 + idx * 2);
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
  ];

  pages.forEach((pageDraws, idx) => {
    const pageObjId = 5 + idx * 2;
    const streamObjId = pageObjId + 1;
    const streamLines: string[] = ['BT'];
    for (const item of pageDraws) {
      const font = item.bold ? '/F2' : '/F1';
      streamLines.push(`${font} ${item.size.toFixed(2)} Tf`);
      streamLines.push(`1 0 0 1 ${item.x.toFixed(2)} ${item.y.toFixed(2)} Tm`);
      streamLines.push(`(${escapePdfLiteral(item.text)}) Tj`);
    }
    streamLines.push('ET');
    const streamContent = `${streamLines.join('\n')}\n`;
    const streamByteLen = encoder.encode(streamContent).byteLength;

    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamObjId} 0 R >>\nendobj\n`,
    );
    objects.push(`${streamObjId} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamContent}endstream\nendobj\n`);
  });

  const chunks: Uint8Array[] = [];
  let offset = 0;
  const pushText = (str: string) => {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    offset += bytes.byteLength;
  };

  pushText('%PDF-1.4\n');
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(offset);
    pushText(obj);
  }

  const xrefOffset = offset;
  const xrefLines: string[] = [`xref\n0 ${objects.length + 1}`, '0000000000 65535 f '];
  for (let i = 1; i <= objects.length; i += 1) {
    const pos = String(offsets[i] ?? 0).padStart(10, '0');
    xrefLines.push(`${pos} 00000 n `);
  }
  pushText(`${xrefLines.join('\n')}\n`);
  pushText(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}
