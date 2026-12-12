// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the XSS-safe Slide-Over XML Preview Drawer (Wave 66a, issue #7989, Refs #7895).
// Kept free of browser globals and API clients so unit tests run cleanly in Node.

export const XML_PREVIEW_MAX_BYTES = 512 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function capXmlForDisplay(raw: string): { text: string; truncated: boolean } {
  const encoded = utf8Encoder.encode(raw);
  if (encoded.byteLength <= XML_PREVIEW_MAX_BYTES) return { text: raw, truncated: false };
  const sliced = utf8Decoder.decode(encoded.subarray(0, XML_PREVIEW_MAX_BYTES)).replace(/\uFFFD+$/, '');
  return { text: sliced, truncated: true };
}

export function filterXmlLines(raw: string, query: string): { text: string; matchCount: number } {
  const q = query.trim().toLowerCase();
  if (!q) return { text: raw, matchCount: 0 };
  const lines = raw.split('\n');
  const matched = lines.filter((line) => line.toLowerCase().includes(q));
  return { text: matched.join('\n'), matchCount: matched.length };
}

export type PreviewFileTypeKey = 'nd123Xml' | 'pdf' | 'excel' | 'csv' | 'image' | 'zip' | 'other';

function fileExtension(filename: string | undefined): string {
  if (!filename) return '';
  const match = /\.([a-z0-9]+)$/i.exec(filename.trim());
  return match?.[1]?.toLowerCase() ?? '';
}

export function resolvePreviewFileTypeBadgeKey(input: {
  isXml: boolean;
  contentType: string;
  filename?: string | undefined;
}): PreviewFileTypeKey {
  if (input.isXml) return 'nd123Xml';

  const mime = (input.contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  const ext = fileExtension(input.filename);

  if (mime === 'application/xml' || mime === 'text/xml' || ext === 'xml') {
    return 'nd123Xml';
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime.includes('spreadsheetml') ||
    ext === 'xlsx' ||
    ext === 'xls'
  ) {
    return 'excel';
  }
  if (mime === 'text/csv' || mime === 'application/csv' || ext === 'csv') {
    return 'csv';
  }
  if (
    mime.startsWith('image/') ||
    ext === 'png' ||
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'webp' ||
    ext === 'gif' ||
    ext === 'heic'
  ) {
    return 'image';
  }
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed' || ext === 'zip') {
    return 'zip';
  }
  return 'other';
}
