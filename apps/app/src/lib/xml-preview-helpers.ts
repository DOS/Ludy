// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the XSS-safe Slide-Over XML Preview Drawer (Wave 66a, issue #7989, Refs #7895).
// Kept free of browser globals and API clients so unit tests run cleanly in Node.

export const XML_PREVIEW_MAX_BYTES = 512 * 1024;

export function capXmlForDisplay(raw: string): { text: string; truncated: boolean } {
  if (raw.length <= XML_PREVIEW_MAX_BYTES) return { text: raw, truncated: false };
  return { text: raw.slice(0, XML_PREVIEW_MAX_BYTES), truncated: true };
}

export function filterXmlLines(raw: string, query: string): { text: string; matchCount: number } {
  const q = query.trim().toLowerCase();
  if (!q) return { text: raw, matchCount: 0 };
  const lines = raw.split('\n');
  const matched = lines.filter((line) => line.toLowerCase().includes(q));
  return { text: matched.join('\n'), matchCount: matched.length };
}
