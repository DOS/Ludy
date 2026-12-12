// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for XSS-Safe Slide-Over XML Preview Drawer helpers, ND123 adjustment/discount parser, and source invariants (Wave 66a #7989, Wave 68d Refs #8068).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detectPreviewAdjustmentKind,
  isXmlInvoiceFile,
  parseEInvoiceXmlPreview,
} from '../src/lib/einvoice-xml-preview.ts';
import {
  XML_PREVIEW_MAX_BYTES,
  capXmlForDisplay,
  filterXmlLines,
  resolvePreviewFileTypeBadgeKey,
} from '../src/lib/xml-preview-helpers.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const DRAWER_SOURCE = readFileSync(
  fileURLToPath(new URL('../src/components/xml-preview-drawer.tsx', import.meta.url)),
  'utf8',
);

const PARSER_SOURCE = readFileSync(
  fileURLToPath(new URL('../src/lib/einvoice-xml-preview.ts', import.meta.url)),
  'utf8',
);

interface FakeXmlNode {
  tagName: string;
  children: FakeXmlNode[];
  textParts: string[];
  readonly textContent: string;
  getElementsByTagName(tag: string): FakeXmlNode[];
}

function makeFakeXmlNode(tagName: string): FakeXmlNode {
  const node: FakeXmlNode = {
    tagName,
    children: [],
    textParts: [],
    get textContent(): string {
      return this.textParts.join('') + this.children.map((c) => c.textContent).join('');
    },
    getElementsByTagName(tag: string): FakeXmlNode[] {
      const out: FakeXmlNode[] = [];
      const visit = (cur: FakeXmlNode) => {
        for (const child of cur.children) {
          if (child.tagName === tag) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    },
  };
  return node;
}

class FakeXmlDomParser {
  parseFromString(xml: string): FakeXmlNode {
    const root = makeFakeXmlNode('#document');
    const stack: FakeXmlNode[] = [root];
    const tokenRe = /<(\/?)([A-Za-z0-9_:-]+)[^>]*?>|([^<]+)/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(xml)) !== null) {
      const [, closing, tag, text] = match;
      const top = stack[stack.length - 1] ?? root;
      if (text !== undefined) {
        top.textParts.push(text);
      } else if (tag) {
        if (closing === '/') {
          if (stack.length > 1) stack.pop();
        } else {
          const el = makeFakeXmlNode(tag);
          top.children.push(el);
          if (!match[0].endsWith('/>')) stack.push(el);
        }
      }
    }
    return root;
  }
}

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
    expect(PARSER_SOURCE).not.toMatch(/innerHTML/);
  });
});

describe('Wave 68d ND123 TTHDLQuan & TChat=3 XML preview parser', () => {
  beforeEach(() => {
    vi.stubGlobal('DOMParser', FakeXmlDomParser);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses TTHDLQuan adjustment invoice (TCHDon=2) and detects return_decrease', () => {
    const xml = `
      <HDon>
        <DLHDon>
          <TTChung>
            <KHMSHDon>1</KHMSHDon>
            <KHHDon>C25TAA</KHHDon>
            <SHDon>0000456</SHDon>
            <NLap>2025-11-15</NLap>
            <DVTTe>VND</DVTTe>
            <TTHDLQuan>
              <TCHDon>2</TCHDon>
              <KHMSHDCLQuan>1</KHMSHDCLQuan>
              <KHHDCLQuan>C25TAA</KHHDCLQuan>
              <SHDCLQuan>0000123</SHDCLQuan>
              <NLHDCLQuan>2025-11-01</NLHDCLQuan>
            </TTHDLQuan>
          </TTChung>
          <NDHDon>
            <NBan><Ten>Cong ty NCC A</Ten><MST>0101234564</MST></NBan>
            <NMua><Ten>Cong ty Mua B</Ten><MST>0309876546</MST></NMua>
            <DSHHDVu>
              <HHDVu>
                <TChat>1</TChat>
                <STT>1</STT>
                <THHDVu>Hàng trả lại theo biên bản</THHDVu>
                <ThTien>-500000</ThTien>
              </HHDVu>
            </DSHHDVu>
            <TToan>
              <TgTCThue>-500000</TgTCThue>
              <TgTThue>-50000</TgTThue>
              <TgTTTBSo>-550000</TgTTTBSo>
            </TToan>
          </NDHDon>
        </DLHDon>
      </HDon>
    `;

    const parsed = parseEInvoiceXmlPreview(xml);
    expect(parsed).not.toBeNull();
    expect(parsed?.relatedInvoice).toEqual({
      kind: 'adjustment',
      series: '1C25TAA',
      number: '0000123',
      issueDate: '2025-11-01',
    });
    expect(parsed?.tradeDiscountLineCount).toBe(0);
    expect(parsed ? detectPreviewAdjustmentKind(parsed) : null).toBe('return_decrease');
  });

  it('parses TTHDLQuan replacement invoice (TCHDon=1) and detects replacement', () => {
    const xml = `
      <HDon>
        <DLHDon>
          <TTChung>
            <KHMSHDon>1</KHMSHDon>
            <KHHDon>C25TAA</KHHDon>
            <SHDon>0000789</SHDon>
            <NLap>2025-11-20</NLap>
            <TTHDLQuan>
              <TCHDon>1</TCHDon>
              <KHMSHDCLQuan>1</KHMSHDCLQuan>
              <KHHDCLQuan>C25TAA</KHHDCLQuan>
              <SHDCLQuan>0000123</SHDCLQuan>
              <NLHDCLQuan>2025-11-01</NLHDCLQuan>
            </TTHDLQuan>
          </TTChung>
          <NDHDon>
            <TToan><TgTCThue>1000000</TgTCThue><TgTThue>100000</TgTThue><TgTTTBSo>1100000</TgTTTBSo></TToan>
          </NDHDon>
        </DLHDon>
      </HDon>
    `;

    const parsed = parseEInvoiceXmlPreview(xml);
    expect(parsed?.relatedInvoice?.kind).toBe('replacement');
    expect(parsed?.relatedInvoice?.number).toBe('0000123');
    expect(parsed ? detectPreviewAdjustmentKind(parsed) : null).toBe('replacement');
  });

  it('counts line TChat=3 trade discount lines and detects trade_discount', () => {
    const xml = `
      <HDon>
        <DLHDon>
          <TTChung>
            <KHMSHDon>1</KHMSHDon>
            <KHHDon>C25TAA</KHHDon>
            <SHDon>0000999</SHDon>
            <NLap>2025-11-25</NLap>
          </TTChung>
          <NDHDon>
            <DSHHDVu>
              <HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>May in</THHDVu><ThTien>2000000</ThTien></HHDVu>
              <HHDVu><TChat>3</TChat><STT>2</STT><THHDVu>Chiết khấu thương mại 5%</THHDVu><ThTien>-100000</ThTien></HHDVu>
            </DSHHDVu>
            <TToan><TgTCThue>1900000</TgTCThue><TgTThue>190000</TgTThue><TgTTTBSo>2090000</TgTTTBSo></TToan>
          </NDHDon>
        </DLHDon>
      </HDon>
    `;

    const parsed = parseEInvoiceXmlPreview(xml);
    expect(parsed?.relatedInvoice).toBeNull();
    expect(parsed?.tradeDiscountLineCount).toBe(1);
    expect(parsed?.lines[0]?.isTradeDiscount).toBeUndefined();
    expect(parsed?.lines[1]?.isTradeDiscount).toBe(true);
    expect(parsed ? detectPreviewAdjustmentKind(parsed) : null).toBe('trade_discount');
  });

  it('returns null relatedInvoice and null adjustmentKind for standard invoice', () => {
    const xml = `
      <HDon>
        <DLHDon>
          <TTChung>
            <KHMSHDon>1</KHMSHDon>
            <KHHDon>C25TAA</KHHDon>
            <SHDon>0000100</SHDon>
            <NLap>2025-11-01</NLap>
          </TTChung>
          <NDHDon>
            <DSHHDVu>
              <HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Dich vu tu van</THHDVu><ThTien>1000000</ThTien></HHDVu>
            </DSHHDVu>
            <TToan><TgTCThue>1000000</TgTCThue><TgTThue>100000</TgTThue><TgTTTBSo>1100000</TgTTTBSo></TToan>
          </NDHDon>
        </DLHDon>
      </HDon>
    `;

    const parsed = parseEInvoiceXmlPreview(xml);
    expect(parsed?.relatedInvoice).toBeNull();
    expect(parsed?.tradeDiscountLineCount).toBe(0);
    expect(parsed ? detectPreviewAdjustmentKind(parsed) : null).toBeNull();
  });
});

describe('Issue #8359 XML Preview Drawer localized file-type badges', () => {
  it('maps XML, PDF, Excel, CSV, image, ZIP, and fallback content types to localized badge keys', () => {
    expect(resolvePreviewFileTypeBadgeKey({ isXml: true, contentType: 'application/xml', filename: 'hd.xml' })).toBe('nd123Xml');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'text/xml; charset=utf-8', filename: 'hd.xml' })).toBe('nd123Xml');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'application/pdf', filename: 'hd.pdf' })).toBe('pdf');
    expect(
      resolvePreviewFileTypeBadgeKey({
        isXml: false,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        filename: 'sao-ke.xlsx',
      }),
    ).toBe('excel');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'application/vnd.ms-excel', filename: 'sao-ke.xls' })).toBe('excel');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'text/csv; charset=utf-8', filename: 'bank.csv' })).toBe('csv');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'image/png', filename: 'receipt.png' })).toBe('image');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'image/jpeg', filename: 'receipt.jpg' })).toBe('image');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'application/zip', filename: 'batch.zip' })).toBe('zip');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'application/octet-stream', filename: 'scan.pdf' })).toBe('pdf');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: 'application/octet-stream', filename: 'unknown.bin' })).toBe('other');
    expect(resolvePreviewFileTypeBadgeKey({ isXml: false, contentType: '', filename: '' })).toBe('other');
  });

  it('classifies OOXML Excel workbooks as excel instead of ND123 XML via isXmlInvoiceFile', () => {
    const xlsxMeta = {
      filename: 'sao-ke.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
    const isXml = isXmlInvoiceFile(xlsxMeta);
    expect(isXml).toBe(false);
    expect(resolvePreviewFileTypeBadgeKey({ isXml, ...xlsxMeta })).toBe('excel');

    const xmlMeta = {
      filename: 'hoa-don.xml',
      contentType: 'application/xml; charset=utf-8',
    };
    expect(isXmlInvoiceFile(xmlMeta)).toBe(true);
    expect(resolvePreviewFileTypeBadgeKey({ isXml: isXmlInvoiceFile(xmlMeta), ...xmlMeta })).toBe('nd123Xml');
  });

  it('does not render raw contentType or hardcoded ND123 XML in XmlPreviewDrawer badges', () => {
    expect(DRAWER_SOURCE).not.toMatch(/>ND123 XML</);
    expect(DRAWER_SOURCE).not.toMatch(/\{contentType\}</);
    expect(DRAWER_SOURCE).toContain('resolvePreviewFileTypeBadgeKey');
    expect(DRAWER_SOURCE).toContain('drawer.fileTypes.');
  });

  it('has concise localized file-type labels with vi/en key parity', () => {
    const viTypes = viMessages.financeIntake.drawer.fileTypes;
    const enTypes = enMessages.financeIntake.drawer.fileTypes;
    expect(Object.keys(viTypes).sort()).toEqual(Object.keys(enTypes).sort());
    expect(viTypes.nd123Xml).toBe('Hóa đơn XML (NĐ 123)');
    expect(viTypes.pdf).toBe('PDF');
    expect(viTypes.excel).toBe('Excel');
    expect(viTypes.image).toBe('Ảnh');
    expect(enTypes.nd123Xml).toBe('ND123 XML Invoice');
    expect(enTypes.image).toBe('Image');
  });
});
