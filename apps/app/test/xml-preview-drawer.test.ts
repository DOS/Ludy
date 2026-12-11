// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for XSS-Safe Slide-Over XML Preview Drawer helpers and source invariants (Wave 66a, #7989).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { XML_PREVIEW_MAX_BYTES, capXmlForDisplay, filterXmlLines } from '../src/lib/xml-preview-helpers.ts';

const DRAWER_SOURCE = readFileSync(
  fileURLToPath(new URL('../src/components/xml-preview-drawer.tsx', import.meta.url)),
  'utf8',
);

describe('Wave 66a XSS-safe XML Preview Drawer', () => {
  it('caps raw XML display at 512 KB and flags truncation', () => {
    const small = capXmlForDisplay('<HDon><SHDon>123</SHDon></HDon>');
    expect(small.truncated).toBe(false);
    expect(small.text).toContain('<SHDon>123</SHDon>');

    const huge = 'a'.repeat(XML_PREVIEW_MAX_BYTES + 100);
    const capped = capXmlForDisplay(huge);
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBe(XML_PREVIEW_MAX_BYTES);

    // Multi-byte Vietnamese UTF-8 characters (3 bytes each): UTF-16 length <= 512 KB, UTF-8 bytes > 512 KB.
    const multiByte = 'ệ'.repeat(200_000);
    expect(multiByte.length).toBeLessThanOrEqual(XML_PREVIEW_MAX_BYTES);
    const cappedMulti = capXmlForDisplay(multiByte);
    expect(cappedMulti.truncated).toBe(true);
    expect(new TextEncoder().encode(cappedMulti.text).byteLength).toBeLessThanOrEqual(XML_PREVIEW_MAX_BYTES);
    expect(cappedMulti.text.endsWith('\uFFFD')).toBe(false);
  });

  it('filters XML lines case-insensitively without mutating content', () => {
    const xml = '<HDon>\n  <SHDon>0000123</SHDon>\n  <Ten>Cong ty ABC</Ten>\n</HDon>';
    const res = filterXmlLines(xml, 'shdon');
    expect(res.matchCount).toBe(1);
    expect(res.text).toBe('  <SHDon>0000123</SHDon>');
  });

  it('contains zero dangerouslySetInnerHTML, zero XSLT, and zero iframe srcDoc', () => {
    expect(DRAWER_SOURCE).not.toMatch(/dangerouslySetInnerHTML/);
    expect(DRAWER_SOURCE).not.toMatch(/XSLTProcessor/);
    expect(DRAWER_SOURCE).not.toMatch(/srcDoc/i);
  });
});
