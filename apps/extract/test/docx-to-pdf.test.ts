// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { PDFDocument, PDFPage } from 'pdf-lib';
import {
  EXTRACT_LIMITS,
  encodeDocxMergeToPdfInput,
} from '@ludy/extract-contract';
import { DocxError } from '../src/docx-text.ts';
import {
  MAX_DOCX_PARAGRAPH_CHARS,
  convertDocxToPdf,
  mergeDocxToPdf,
  neutralizeMergeDoubleBraces,
} from '../src/docx-to-pdf.ts';
import { PdfFontContext, tokenizeBreakableText } from '../src/fonts.ts';
import { parse } from '../src/parse.ts';
import { createExtractApp } from '../src/server.ts';
import { buildZip } from './zip-fixture.ts';

function buildDocx(parts: Record<string, string>) {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    ...Object.entries(parts).map(([name, data]) => ({ name, data })),
  ]);
}

describe('docx_to_pdf conversion (#4721)', () => {
  it('converts Vietnamese headings, lists, tables, page breaks and split placeholder tags into a tagged A4 PDF', async () => {
    const docx = buildDocx({
      'word/styles.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>',
        '<w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>',
        '</w:styles>',
      ].join(''),
      'word/numbering.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>',
        '<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>',
        '<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>',
        '<w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>',
        '</w:numbering>',
      ].join(''),
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body>',
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr><w:r><w:t>HỢP ĐỒNG CUNG CẤP DỊCH VỤ</w:t></w:r></w:p>',
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Điều khoản thanh toán bằng đồng Việt Nam.</w:t></w:r></w:p>',
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Cam kết bảo mật thông tin giữa hai bên.</w:t></w:r></w:p>',
        '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Hỗ trợ kỹ thuật trực tuyến.</w:t></w:r></w:p>',
        '<w:tbl>',
        '  <w:tblPr><w:tblBorders><w:top w:val="single"/><w:insideH w:val="single"/><w:insideV w:val="single"/></w:tblBorders></w:tblPr>',
        '  <w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>',
        '  <w:tr>',
        '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bên A</w:t></w:r></w:p></w:tc>',
        '    <w:tc><w:p><w:r><w:t>Công ty TNHH Thương Mại Ánh Dương</w:t></w:r></w:p></w:tc>',
        '  </w:tr>',
        '</w:tbl>',
        '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
        '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Đại diện ký tên: </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>{{sig</w:t></w:r><w:r><w:t>nature, r1}}</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Ngày ký: {{date, r1}} | Ghi chú: {{text, r1}} | Chọn: {{dropdown, r1, Đồng ý|Từ chối}}</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join(''),
    });

    const converted = await parse('docx_to_pdf', docx);
    expect(converted.ok).toBe(true);
    if (!converted.ok || converted.kind !== 'docx_to_pdf') {
      throw new Error(`unexpected result: ${JSON.stringify(converted)}`);
    }
    expect(converted.pageCount).toBe(2);
    expect(converted.warnings).toEqual([]);

    const pdfBytes = Buffer.from(converted.pdfBase64, 'base64');
    const pdfDoc = await PDFDocument.load(pdfBytes);
    expect(pdfDoc.getPageCount()).toBe(2);
    const pageSize = pdfDoc.getPage(0).getSize();
    expect(pageSize.width).toBeCloseTo(595.28, 1);
    expect(pageSize.height).toBeCloseTo(841.89, 1);

    const inspected = await parse('pdf_inspect', pdfBytes);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok || inspected.kind !== 'pdf_inspect') {
      throw new Error(`unexpected inspect result: ${JSON.stringify(inspected)}`);
    }
    expect(inspected.pageCount).toBe(2);
    const fullText = inspected.pages.map((p) => p.text).join('\n');
    expect(fullText).toContain('HỢP ĐỒNG CUNG CẤP DỊCH VỤ');
    expect(fullText).toContain('1. Điều khoản thanh toán bằng đồng Việt Nam.');
    expect(fullText).toContain('2. Cam kết bảo mật thông tin giữa hai bên.');
    expect(fullText).toContain('Công ty TNHH Thương Mại Ánh Dương');

    expect(inspected.detectedTags.map((t) => [t.fieldType, t.roleKey, t.pageNumber])).toEqual([
      ['signature', 'r1', 2],
      ['date', 'r1', 2],
      ['text', 'r1', 2],
      ['dropdown', 'r1', 2],
    ]);
    const dropdownTag = inspected.detectedTags.find((t) => t.fieldType === 'dropdown');
    expect(dropdownTag?.options).toEqual(['Đồng ý', 'Từ chối']);
  });

  it('emits typed warnings for skipped images, floating shapes, OLE objects, multi-columns and headers/footers', async () => {
    const docx = buildDocx({
      'word/header1.xml':
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Mẫu nội bộ</w:t></w:r></w:p></w:hdr>',
      'word/media/logo.png': 'fake-png',
      'word/embeddings/sheet.xlsx': 'fake-ole',
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">',
        '<w:body>',
        '<w:p><w:r><w:drawing><wp:anchor><a:blip/></wp:anchor></w:drawing><w:object/><w:t>Nội dung hợp đồng</w:t></w:r></w:p>',
        '<w:sectPr><w:cols w:num="2"/></w:sectPr>',
        '</w:body></w:document>',
      ].join(''),
    });

    const converted = await parse('docx_to_pdf', docx);
    expect(converted.ok).toBe(true);
    if (!converted.ok || converted.kind !== 'docx_to_pdf') throw new Error('expected ok');
    expect(new Set(converted.warnings)).toEqual(
      new Set([
        'images_skipped',
        'ole_objects_skipped',
        'headers_footers_simplified',
        'floating_shapes_skipped',
        'complex_columns_simplified',
      ]),
    );
  });

  it('refuses XXE, OLE2, encrypted entries, Track Changes, hidden text, empty and >200-page inputs fail-closed', async () => {
    const emptyRes = await parse('docx_to_pdf', new Uint8Array(0));
    expect(emptyRes).toMatchObject({ ok: false, code: 'invalid' });

    const tooBigRes = await parse('docx_to_pdf', new Uint8Array(EXTRACT_LIMITS.maxSignDocxBytes + 1));
    expect(tooBigRes).toMatchObject({ ok: false, code: 'invalid' });

    const app = createExtractApp();
    const httpTooBig = await app.request('/extract?kind=docx_to_pdf', {
      method: 'POST',
      body: new Uint8Array(EXTRACT_LIMITS.maxSignDocxBytes + 1),
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(httpTooBig.status).toBe(413);
    expect(await httpTooBig.json()).toMatchObject({ ok: false, code: 'too_large' });

    const ole2Res = await parse('docx_to_pdf', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
    expect(ole2Res).toMatchObject({ ok: false, code: 'invalid' });

    const encryptedPkg = buildDocx({
      EncryptionInfo: 'secret-header',
      EncryptedPackage: 'ciphertext',
      'word/document.xml': '<w:document><w:body><w:p/></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', encryptedPkg)).toMatchObject({ ok: false, code: 'invalid' });

    const xxe = buildDocx({
      'word/document.xml':
        '<?xml version="1.0"?><!DOCTYPE doc [<!ENTITY secret "leak">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&secret;</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', xxe)).toMatchObject({ ok: false, code: 'invalid' });

    for (const tcTag of [
      '<w:ins w:id="1"><w:r><w:t>Điều khoản chèn</w:t></w:r></w:ins>',
      '<w:del w:id="2"><w:r><w:delText>Điều khoản xóa</w:delText></w:r></w:del>',
      '<w:moveFrom w:id="3"><w:r><w:t>Chuyển đi</w:t></w:r></w:moveFrom>',
      '<w:moveTo w:id="4"><w:r><w:t>Chuyển đến</w:t></w:r></w:moveTo>',
    ]) {
      const tracked = buildDocx({
        'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${tcTag}</w:p></w:body></w:document>`,
      });
      expect(await parse('docx_to_pdf', tracked)).toMatchObject({ ok: false, code: 'invalid' });
    }

    const hiddenRun = buildDocx({
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Điều khoản bí mật</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', hiddenRun)).toMatchObject({ ok: false, code: 'invalid' });

    const falseVanishAllowed = buildDocx({
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>Hợp đồng bình thường</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', falseVanishAllowed)).toMatchObject({ ok: true, kind: 'docx_to_pdf', pageCount: 1 });

    const manyBreaks = Array.from({ length: 201 }, (_, i) => `<w:p><w:r><w:t>Trang ${i + 1}</w:t><w:br w:type="page"/></w:r></w:p>`).join('');
    const tooManyPages = buildDocx({
      'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${manyBreaks}</w:body></w:document>`,
    });
    expect(await parse('docx_to_pdf', tooManyPages)).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('resolves XML namespaces by URI, rejects aliased revisions/vanish, formatting revisions, unclosed XML, and docDefaults vanish', async () => {
    const aliasedValid = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<x:document xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<x:body><x:p><x:r><x:rPr><x:b/><x:vanish x:val="0"/></x:rPr><x:t>Hợp đồng chuẩn hóa</x:t></x:r></x:p></x:body>',
        '</x:document>',
      ].join(''),
    });
    const aliasedRes = await parse('docx_to_pdf', aliasedValid);
    expect(aliasedRes).toMatchObject({ ok: true, kind: 'docx_to_pdf', pageCount: 1 });
    if (!aliasedRes.ok || aliasedRes.kind !== 'docx_to_pdf') throw new Error('expected ok');
    const inspected = await parse('pdf_inspect', Buffer.from(aliasedRes.pdfBase64, 'base64'));
    expect(inspected).toMatchObject({ ok: true, kind: 'pdf_inspect' });
    if (inspected.ok && inspected.kind === 'pdf_inspect') {
      expect(inspected.pages[0]?.text).toContain('Hợp đồng chuẩn hóa');
    }

    const strictDefaultNsValid = buildDocx({
      'word/document.xml':
        '<?xml version="1.0" encoding="UTF-8"?><document xmlns="http://purl.oclc.org/ooxml/wordprocessingml/main"><body><p><r><t>Strict OOXML</t></r></p></body></document>',
    });
    expect(await parse('docx_to_pdf', strictDefaultNsValid)).toMatchObject({ ok: true, kind: 'docx_to_pdf', pageCount: 1 });

    for (const badAliasDoc of [
      '<x:document xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><x:body><x:p><x:ins x:id="1"><x:r><x:t>Chèn</x:t></x:r></x:ins></x:p></x:body></x:document>',
      '<x:document xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><x:body><x:p><x:del x:id="1"><x:r><x:delText>Xóa</x:delText></x:r></x:del></x:p></x:body></x:document>',
      '<x:document xmlns:x="http://purl.oclc.org/ooxml/wordprocessingml/main"><x:body><x:p><x:r><x:rPr><x:vanish/></x:rPr><x:t>Ẩn</x:t></x:r></x:p></x:body></x:document>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pPrChange w:id="1"><w:pPr/></w:pPrChange></w:pPr><w:r><w:t>Đổi định dạng</w:t></w:r></w:p></w:body></w:document>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Chưa đóng</w:t></w:r></w:p></w:body>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p></w:r></w:body></w:document>',
    ]) {
      expect(await parse('docx_to_pdf', buildDocx({ 'word/document.xml': badAliasDoc }))).toMatchObject({ ok: false, code: 'invalid' });
    }

    const docDefaultsHidden = buildDocx({
      'word/styles.xml':
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Ẩn mặc định</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', docDefaultsHidden)).toMatchObject({ ok: false, code: 'invalid' });

    const docDefaultsVisible = buildDocx({
      'word/styles.xml':
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:vanish w:val="0"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hiển thị bình thường</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', docDefaultsVisible)).toMatchObject({ ok: true, kind: 'docx_to_pdf', pageCount: 1 });
  });

  it('clamps oversized indents, handles footnotes/endnotes warnings & security, bounds paragraph text, handles narrow/tall tables, and emits output_too_large reason', async () => {
    const bigIndent = buildDocx({
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:ind w:left="20000" w:right="4000"/></w:pPr><w:r><w:t>Văn bản lùi lề rất lớn</w:t></w:r></w:p></w:body></w:document>',
    });
    const bigIndentRes = await parse('docx_to_pdf', bigIndent);
    expect(bigIndentRes).toMatchObject({ ok: true, kind: 'docx_to_pdf', warnings: ['complex_columns_simplified'] });

    const separatorOnlyFootnotes = buildDocx({
      'word/footnotes.xml':
        '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote></w:footnotes>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Không có chú thích</w:t></w:r></w:p></w:body></w:document>',
    });
    const sepRes = await parse('docx_to_pdf', separatorOnlyFootnotes);
    expect(sepRes).toMatchObject({ ok: true, kind: 'docx_to_pdf', warnings: [] });

    const withFootnoteRef = buildDocx({
      'word/footnotes.xml':
        '<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:footnote w:id="1"><w:p><w:r><w:t>Chú thích 1</w:t></w:r></w:p></w:footnote></w:footnotes>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Điều khoản chính</w:t><w:footnoteReference w:id="1"/></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', withFootnoteRef)).toMatchObject({ ok: true, kind: 'docx_to_pdf', warnings: ['footnotes_skipped'] });

    const dirtyEndnotes = buildDocx({
      'word/endnotes.xml':
        '<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:endnote w:id="1"><w:p><w:ins w:id="1"><w:r><w:t>Ẩn</w:t></w:r></w:ins></w:p></w:endnote></w:endnotes>',
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Nội dung</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(await parse('docx_to_pdf', dirtyEndnotes)).toMatchObject({ ok: false, code: 'invalid' });

    const longPara = buildDocx({
      'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${'a'.repeat(MAX_DOCX_PARAGRAPH_CHARS + 1)}</w:t></w:r></w:p></w:body></w:document>`,
    });
    const longParaRes = await parse('docx_to_pdf', longPara);
    expect(longParaRes).toMatchObject({ ok: false, code: 'invalid' });

    const narrowCols = buildDocx({
      'word/document.xml': [
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
        '<w:tbl>',
        '<w:tblGrid><w:gridCol w:w="220"/><w:gridCol w:w="9000"/></w:tblGrid>',
        '<w:tr><w:tc><w:p><w:r><w:t>ABCDEFGHIJKLMNOP</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cột rộng</w:t></w:r></w:p></w:tc></w:tr>',
        '</w:tbl></w:body></w:document>',
      ].join(''),
    });
    expect(await parse('docx_to_pdf', narrowCols)).toMatchObject({ ok: true, kind: 'docx_to_pdf', warnings: [] });

    const tallRowLines = Array.from({ length: 80 }, (_, idx) => `<w:p><w:r><w:t>Dòng bảng rất cao số ${idx + 1}</w:t></w:r></w:p>`).join('');
    const tallRow = buildDocx({
      'word/document.xml': [
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
        '<w:tbl><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>',
        `<w:tr><w:tc>${tallRowLines}</w:tc><w:tc><w:p><w:r><w:t>Cột 2</w:t></w:r></w:p></w:tc></w:tr>`,
        '</w:tbl></w:body></w:document>',
      ].join(''),
    });
    expect(await parse('docx_to_pdf', tallRow)).toMatchObject({
      ok: true,
      kind: 'docx_to_pdf',
      warnings: ['complex_columns_simplified'],
    });

    const tinyDoc = buildDocx({
      'word/document.xml':
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:body></w:document>',
    });
    const saveSpy = vi.spyOn(PDFDocument.prototype, 'save').mockResolvedValue(new Uint8Array(EXTRACT_LIMITS.maxFileBytes + 1));
    try {
      let caught: unknown;
      try {
        await convertDocxToPdf(tinyDoc);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DocxError);
      expect((caught as DocxError).reason).toBe('output_too_large');
      expect(await parse('docx_to_pdf', tinyDoc)).toMatchObject({ ok: false, code: 'too_large' });
    } finally {
      saveSpy.mockRestore();
    }
  });

  it('omits empty spacer blocks for standalone page-break runs without adding EOF blank pages or top-of-page vertical gaps (#4729)', async () => {
    const drawn: Array<{ text: string; x: number; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (this: PdfFontContext, page, raw, options) {
      drawn.push({ text: raw, x: options.x, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docxWithBreaks = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Trang 1</w:t></w:r></w:p>',
          '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
          '<w:p><w:r><w:t>Trang 2</w:t></w:r></w:p>',
          '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docxWithBreaks);
      expect(res.pageCount).toBe(2);
      const p1 = drawn.find((d) => d.text === 'Trang 1');
      const p2 = drawn.find((d) => d.text === 'Trang 2');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      expect(p2!.y).toBeCloseTo(p1!.y, 3);

      // Explicit leading w:br type="page" moves content to page 2 (unlike pageBreakBefore on paragraph 1),
      // while trailing explicit break after the last paragraph adds no extra EOF page.
      drawn.length = 0;
      const singleLeadingBreakDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
          '<w:p><w:r><w:t>Sau ngắt đầu</w:t><w:br w:type="page"/></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const leadingRes = await convertDocxToPdf(singleLeadingBreakDocx);
      expect(leadingRes.pageCount).toBe(2);
      expect(drawn.find((d) => d.text === 'Sau ngắt đầu')?.y).toBeCloseTo(p1!.y, 3);

      // w:pageBreakBefore on paragraph 1 plus trailing w:br type="page" yields 1 page total.
      drawn.length = 0;
      const singlePageDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Duy nhất</w:t><w:br w:type="page"/></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const singleRes = await convertDocxToPdf(singlePageDocx);
      expect(singleRes.pageCount).toBe(1);
      expect(drawn.find((d) => d.text === 'Duy nhất')?.y).toBeCloseTo(p1!.y, 3);

      // Consecutive page breaks between content paragraphs preserve an intentional blank page in between.
      drawn.length = 0;
      const doubleBreakDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Trước ngắt đôi</w:t></w:r></w:p>',
          '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
          '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
          '<w:p><w:r><w:t>Sau ngắt đôi</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const doubleBreakRes = await convertDocxToPdf(doubleBreakDocx);
      expect(doubleBreakRes.pageCount).toBe(3);
      expect(drawn.find((d) => d.text === 'Sau ngắt đôi')?.y).toBeCloseTo(p1!.y, 3);

      // Section nextPage followed by w:pageBreakBefore both ask only for a fresh page, so no middle blank page is added.
      drawn.length = 0;
      const sectAndPageBreakBeforeDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:pPr><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr><w:r><w:t>Trang A</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Trang B</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const sectBreakBeforeRes = await convertDocxToPdf(sectAndPageBreakBeforeDocx);
      expect(sectBreakBeforeRes.pageCount).toBe(2);
      expect(drawn.find((d) => d.text === 'Trang B')?.y).toBeCloseTo(p1!.y, 3);

      // w:pageBreakBefore before a leading w:br w:type="page" in the same paragraph still yields 3 pages (page 2 stays blank).
      drawn.length = 0;
      const beforeAndInlineBreakDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Đầu</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:br w:type="page"/><w:t>Sau hai ngắt</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const beforeAndInlineRes = await convertDocxToPdf(beforeAndInlineBreakDocx);
      expect(beforeAndInlineRes.pageCount).toBe(3);
      expect(drawn.find((d) => d.text === 'Sau hai ngắt')?.y).toBeCloseTo(p1!.y, 3);

      // An empty paragraph carrying both w:pageBreakBefore and w:sectPr nextPage keeps both breaks (3 pages, middle page blank).
      drawn.length = 0;
      const emptyBothBreaksDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Trước đoạn ngắt</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:pageBreakBefore/><w:sectPr><w:type w:val="nextPage"/></w:sectPr></w:pPr></w:p>',
          '<w:p><w:r><w:t>Sau đoạn ngắt</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const emptyBothBreaksRes = await convertDocxToPdf(emptyBothBreaksDocx);
      expect(emptyBothBreaksRes.pageCount).toBe(3);
      expect(drawn.find((d) => d.text === 'Sau đoạn ngắt')?.y).toBeCloseTo(p1!.y, 3);

      // Two explicit page breaks before the first content paragraph leave pages 1-2 blank and place content on page 3.
      drawn.length = 0;
      const leadingDoubleBreakDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:br w:type="page"/><w:br w:type="page"/><w:t>Đầu trang 3</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const leadingDoubleRes = await convertDocxToPdf(leadingDoubleBreakDocx);
      expect(leadingDoubleRes.pageCount).toBe(3);
      expect(drawn.find((d) => d.text === 'Đầu trang 3')?.y).toBeCloseTo(p1!.y, 3);

      // Trailing double explicit break after content preserves 1 blank page between breaks while dropping the extra page after the final break.
      drawn.length = 0;
      const trailingDoubleBreakDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Trang cuối</w:t><w:br w:type="page"/><w:br w:type="page"/></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const trailingDoubleRes = await convertDocxToPdf(trailingDoubleBreakDocx);
      expect(trailingDoubleRes.pageCount).toBe(2);

      // Plain empty <w:p/> without a page break still preserves intentional vertical spacer height.
      drawn.length = 0;
      const spacerDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Trên</w:t></w:r></w:p>',
          '<w:p/>',
          '<w:p><w:r><w:t>Dưới</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      await convertDocxToPdf(spacerDocx);
      const topY = drawn.find((d) => d.text === 'Trên')!.y;
      const bottomY = drawn.find((d) => d.text === 'Dưới')!.y;
      expect(topY - bottomY).toBeGreaterThan(30);
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('subtracts trimmed trailing whitespace width in flushLine so center and right aligned lines stay aligned (#4729)', async () => {
    const drawn: Array<{ text: string; x: number; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (this: PdfFontContext, page, raw, options) {
      drawn.push({ text: raw, x: options.x, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>CỘNG HÒA</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t xml:space="preserve">CỘNG HÒA            </w:t><w:tab/></w:r></w:p>',
          '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Bên A</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t xml:space="preserve">Bên A            </w:t><w:tab/></w:r></w:p>',
          '<w:tbl>',
          '  <w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>',
          '  <w:tr>',
          '    <w:tc><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Ô bảng</w:t></w:r></w:p></w:tc>',
          '    <w:tc><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t xml:space="preserve">Ô bảng          </w:t><w:tab/></w:r></w:p></w:tc>',
          '  </w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });
      await convertDocxToPdf(docx);

      const centered = drawn.filter((d) => d.text === 'CỘNG HÒA');
      expect(centered).toHaveLength(2);
      expect(centered[1]!.x).toBeCloseTo(centered[0]!.x, 4);

      const rightAligned = drawn.filter((d) => d.text === 'Bên A');
      expect(rightAligned).toHaveLength(2);
      expect(rightAligned[1]!.x).toBeCloseTo(rightAligned[0]!.x, 4);

      const tableCells = drawn.filter((d) => d.text === 'Ô bảng');
      expect(tableCells).toHaveLength(2);
      // Second column starts half a page right of first column, so subtract half CONTENT_WIDTH (241.64 pt).
      expect(tableCells[1]!.x - tableCells[0]!.x).toBeCloseTo((595.28 - 112) / 2, 1);
    } finally {
      drawSpy.mockRestore();
    }
  });
});

describe('docx_to_pdf detectedVariables and docx_merge_to_pdf (#5436)', () => {
  it('detects {{var_key}} across split <w:r><w:t> runs and excludes signing tags', async () => {
    const docx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body>',
        '<w:p><w:r><w:t>Bên mua: </w:t></w:r><w:r><w:t>{{cust</w:t></w:r><w:r><w:t>omer_name}}</w:t></w:r></w:p>',
        '<w:tbl><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid><w:tr>',
        '<w:tc><w:p><w:r><w:t>MST: {{tax_</w:t></w:r><w:r><w:t>code}}</w:t></w:r></w:p></w:tc>',
        '<w:tc><w:p><w:r><w:t>Lặp: {{customer_name}}</w:t></w:r></w:p></w:tc>',
        '</w:tr></w:tbl>',
        '<w:p><w:r><w:t>Ký: {{signature, r1}} {{date}} {{text}} {{signature_r2}}</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join(''),
    });

    const converted = await convertDocxToPdf(docx);
    expect(converted.detectedVariables).toEqual(['customer_name', 'tax_code']);

    const tooManyVarsBody = Array.from({ length: 41 }, (_, i) => `<w:p><w:r><w:t>{{var_${i + 1}}}</w:t></w:r></w:p>`).join('');
    const tooManyDocx = buildDocx({
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${tooManyVarsBody}</w:body></w:document>`,
    });
    await expect(convertDocxToPdf(tooManyDocx)).rejects.toBeInstanceOf(DocxError);
  });

  it('merges split runs and neutralizes {{}} tag injection inside substituted values', async () => {
    expect(neutralizeMergeDoubleBraces('{{signature, r1}} {{{text}}} {{{{nested}}}}')).not.toMatch(/\{\{|\}\}/);

    const drawn: string[] = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (this: PdfFontContext, page, raw, options) {
      drawn.push(raw);
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:p><w:r><w:t>Khách hàng: </w:t></w:r><w:r><w:t>{{comp</w:t></w:r><w:r><w:t>any_name}}</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>Chữ ký hợp lệ: {{signature, r1}}</w:t></w:r></w:p>',
          '</w:body></w:document>',
        ].join(''),
      });

      const mergedPayload = encodeDocxMergeToPdfInput({
        docxBase64: Buffer.from(docx).toString('base64'),
        variables: {
          company_name: 'Công ty {{signature, r2}} {{{text, r2}}} ABC',
        },
      });
      const res = await mergeDocxToPdf(mergedPayload);
      expect(res.ok).toBe(true);
      expect(res.kind).toBe('docx_merge_to_pdf');
      expect(res.detectedVariables).toEqual(['company_name']);
      expect(res.detectedTags.map((t) => [t.fieldType, t.roleKey])).toEqual([['signature', 'r1']]);

      const joinedDrawn = drawn.join(' ');
      expect(joinedDrawn).toContain('Công ty');
      expect(joinedDrawn).not.toContain('{{signature, r2}}');
      expect(joinedDrawn).not.toContain('{{text, r2}}');
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('neutralizes interleaved zero-width and control characters around braces during merge', async () => {
    for (const tricky of [
      '{\u200b{signature, r1}\u200b}',
      '{\uFEFF{text, r1}\uFEFF}',
      '{\u0007{date, r1}\u0007}',
      '{\u0085{stamp, r1}\u0085}',
      '{\u202e{checkbox, r1}\u202c}',
    ]) {
      expect(neutralizeMergeDoubleBraces(tricky)).not.toMatch(/\{\{|\}\}/);
    }

    const docx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body>',
        '<w:p><w:r><w:t>{\u200b</w:t></w:r><w:r><w:t>{{company_name}}</w:t></w:r><w:r><w:t>\uFEFF}</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Chữ ký thật: {{signature, r1}}</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join(''),
    });

    const mergedPayload = encodeDocxMergeToPdfInput({
      docxBase64: Buffer.from(docx).toString('base64'),
      variables: {
        company_name: '{signature, r2\u200b}\u0007 {\u200b{signature, r2}\uFEFF}',
      },
    });
    const res = await mergeDocxToPdf(mergedPayload);
    expect(res.ok).toBe(true);
    expect(res.detectedVariables).toEqual(['company_name']);
    expect(res.detectedTags.map((t) => [t.fieldType, t.roleKey])).toEqual([['signature', 'r1']]);
  });

  it('fails closed on Track Changes or hidden text during docx_merge_to_pdf', async () => {
    const trackedDocx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body><w:p><w:ins w:id="1"><w:r><w:t>{{company_name}}</w:t></w:r></w:ins></w:p></w:body>',
        '</w:document>',
      ].join(''),
    });
    const res = await parse(
      'docx_merge_to_pdf',
      encodeDocxMergeToPdfInput({
        docxBase64: Buffer.from(trackedDocx).toString('base64'),
        variables: { company_name: 'ABC' },
      }),
    );
    expect(res).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('docx_to_pdf CJK fonts, wrapping, run styling, and unsupported glyph warnings (#13296)', () => {
  it('converts mixed Chinese, Traditional Chinese, Japanese, Korean, Vietnamese, and English with zero ? fallback', async () => {
    const docx = buildDocx({
      'word/styles.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>',
        '</w:styles>',
      ].join(''),
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body>',
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr><w:r><w:t>WeCom 企业账号认证申请公函</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>法定代表人：Lê Giang Anh (Giám đốc)，联系电话：+84-28-12345678。</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>标点测试：，。、（）《》“”‘’：；！？</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>繁體：企業帳號認證申請公函 契約簽署</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>日本語：契約書 署名 あいうえお アイウエオ</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>한국어：계약서 서명 대한민국</w:t></w:r></w:p>',
        '</w:body></w:document>',
      ].join(''),
    });

    const converted = await parse('docx_to_pdf', docx);
    expect(converted.ok).toBe(true);
    if (!converted.ok || converted.kind !== 'docx_to_pdf') {
      throw new Error(`unexpected result: ${JSON.stringify(converted)}`);
    }
    expect(converted.warnings).toEqual([]);

    const inspected = await parse('pdf_inspect', Buffer.from(converted.pdfBase64, 'base64'));
    expect(inspected.ok).toBe(true);
    if (!inspected.ok || inspected.kind !== 'pdf_inspect') {
      throw new Error(`unexpected inspect result: ${JSON.stringify(inspected)}`);
    }
    const text = inspected.pages.map((p) => p.text).join('\n');
    expect(text).not.toContain('?');
    expect(text).toContain('WeCom 企业账号认证申请公函');
    expect(text).toContain('Lê Giang Anh');
    expect(text).toContain('Giám đốc');
    expect(text).toContain('企業帳號認證申請公函');
    expect(text).toContain('契約書');
    expect(text).toContain('あいうえお');
    expect(text).toContain('계약서');
    expect(text).toContain('대한민국');
  });

  it('wraps long spaceless Chinese paragraphs cleanly without leading closing punctuation', async () => {
    expect(tokenizeBreakableText('WeCom企业。')).toEqual(['WeCom', '企', '业。']);
    expect(tokenizeBreakableText('（以下简称“甲方”）')).toEqual(['（以', '下', '简', '称', '“甲', '方”）']);

    const pdfDoc = await PDFDocument.create();
    const fonts = await PdfFontContext.create(pdfDoc);
    const longClause =
      '本公函用于确认企业微信账号主体身份及授权管理员信息，甲方承诺所提交之营业执照、法定代表人身份证明及联络信息均为真实有效，如有变更应及时书面通知平台。';
    const wrapped = await fonts.wrapLines(longClause, 'regular', 11, 200);
    expect(wrapped.length).toBeGreaterThan(2);
    const noStartChars = new Set(['，', '。', '、', '；', '：', '！', '？', '）', '》', '”', '’']);
    for (const line of wrapped) {
      const firstChar = Array.from(line)[0] ?? '';
      expect(noStartChars.has(firstChar)).toBe(false);
    }

    const drawnByY = new Map<number, string>();
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      const yKey = Math.round(options.y * 10);
      drawnByY.set(yKey, (drawnByY.get(yKey) ?? '') + raw);
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          `<w:body><w:p><w:r><w:t>WeCom ${longClause}${longClause}</w:t></w:r></w:p></w:body>`,
          '</w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);
      expect(drawnByY.size).toBeGreaterThan(2);
      for (const lineText of drawnByY.values()) {
        const firstChar = Array.from(lineText.trimStart())[0] ?? '';
        expect(noStartChars.has(firstChar)).toBe(false);
      }
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('preserves valid hex w:color, w:u underline, and default hyperlink styling while ignoring invalid color values', async () => {
    const drawnText: Array<{ text: string; color: { red?: number; green?: number; blue?: number } }> = [];
    const drawnLines: Array<{
      start: { x: number; y: number };
      end: { x: number; y: number };
      color: { red?: number; green?: number; blue?: number };
    }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const origDrawLine = PDFPage.prototype.drawLine;

    const textSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      drawnText.push({ text: raw, color: options.color as { red?: number; green?: number; blue?: number } });
      return origDrawText.call(this, page, raw, options);
    });
    const lineSpy = vi.spyOn(PDFPage.prototype, 'drawLine').mockImplementation(function (this: PDFPage, options) {
      drawnLines.push({
        start: options.start,
        end: options.end,
        color: options.color as { red?: number; green?: number; blue?: number },
      });
      return origDrawLine.call(this, options);
    });

    try {
      const docx = buildDocx({
        'word/styles.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/></w:style>',
          '</w:styles>',
        ].join(''),
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
          '<w:body>',
          '<w:p>',
          '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>ID12345</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="auto"/></w:rPr><w:t> AUTO</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="ZZZ"/></w:rPr><w:t> BADHEX</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t> WHITE</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FFFF00"/></w:rPr><w:t> YELLOW</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t> UL</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="none"/></w:rPr><w:t> NOUL</w:t></w:r>',
          '<w:hyperlink r:id="rId1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>https://example.com</w:t></w:r></w:hyperlink>',
          '<w:hyperlink r:id="rId2"><w:r><w:rPr><w:color w:val="008000"/><w:u w:val="none"/></w:rPr><w:t>CUSTOM</w:t></w:r></w:hyperlink>',
          '</w:p>',
          '</w:body></w:document>',
        ].join(''),
      });

      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const redRun = drawnText.find((d) => d.text === 'ID12345');
      expect(redRun?.color.red).toBeCloseTo(1, 3);
      expect(redRun?.color.green).toBeCloseTo(0, 3);
      expect(redRun?.color.blue).toBeCloseTo(0, 3);

      const autoRun = drawnText.find((d) => d.text.includes('AUTO'));
      expect(autoRun?.color.red).toBeCloseTo(0.09, 2);
      expect(autoRun?.color.green).toBeCloseTo(0.11, 2);
      expect(autoRun?.color.blue).toBeCloseTo(0.14, 2);

      const badHexRun = drawnText.find((d) => d.text.includes('BADHEX'));
      expect(badHexRun?.color.red).toBeCloseTo(0.09, 2);

      // Low-contrast / white-on-white colors must fall back to visible TEXT_COLOR so text cannot be hidden visually.
      const whiteRun = drawnText.find((d) => d.text.includes('WHITE'));
      expect(whiteRun?.color.red).toBeCloseTo(0.09, 2);
      expect(whiteRun?.color.green).toBeCloseTo(0.11, 2);
      expect(whiteRun?.color.blue).toBeCloseTo(0.14, 2);

      const yellowRun = drawnText.find((d) => d.text.includes('YELLOW'));
      expect(yellowRun?.color.red).toBeCloseTo(0.09, 2);
      expect(yellowRun?.color.green).toBeCloseTo(0.11, 2);
      expect(yellowRun?.color.blue).toBeCloseTo(0.14, 2);

      const linkRun = drawnText.find((d) => d.text === 'https://example.com');
      expect(linkRun?.color.red).toBeCloseTo(0x05 / 255, 3);
      expect(linkRun?.color.green).toBeCloseTo(0x63 / 255, 3);
      expect(linkRun?.color.blue).toBeCloseTo(0xc1 / 255, 3);

      const customLinkRun = drawnText.find((d) => d.text === 'CUSTOM');
      expect(customLinkRun?.color.red).toBeCloseTo(0, 3);
      expect(customLinkRun?.color.green).toBeCloseTo(0x80 / 255, 3);
      expect(customLinkRun?.color.blue).toBeCloseTo(0, 3);

      // Underline lines: one for "UL" (default dark color) and one for "https://example.com" (hyperlink blue).
      expect(drawnLines).toHaveLength(2);
      expect(drawnLines.some((l) => Math.abs((l.color.blue ?? 0) - 0xc1 / 255) < 0.01)).toBe(true);
    } finally {
      textSpy.mockRestore();
      lineSpy.mockRestore();
    }
  });

  it('keeps Latin/Vietnamese documents on the Be Vietnam Pro fast path and loads only needed CJK subsets', async () => {
    const embedSpy = vi.spyOn(PDFDocument.prototype, 'embedFont');
    try {
      const latinDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body><w:p><w:r><w:t>Hợp đồng thương mại Việt Nam - Lê Giang Anh.</w:t></w:r></w:p></w:body>',
          '</w:document>',
        ].join(''),
      });
      const latinRes = await convertDocxToPdf(latinDocx);
      expect(latinRes.warnings).toEqual([]);
      // Only Be Vietnam Pro regular + bold subsets (latin, vietnamese, latin-ext) are embedded.
      expect(embedSpy).toHaveBeenCalledTimes(6);

      embedSpy.mockClear();
      const scOnlyDocx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body><w:p><w:r><w:t>WeCom 企业账号认证申请公函</w:t></w:r></w:p></w:body>',
          '</w:document>',
        ].join(''),
      });
      const scRes = await convertDocxToPdf(scOnlyDocx);
      expect(scRes.warnings).toEqual([]);
      // 6 Be Vietnam Pro subsets + 1 lazy regular SC subset (no TC, JP, or KR loaded).
      expect(embedSpy).toHaveBeenCalledTimes(7);
    } finally {
      embedSpy.mockRestore();
    }
  });

  it('emits unsupported_glyphs_replaced when a rare code point falls back to ? but not for literal ASCII ?', async () => {
    const literalQuestionDocx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body><w:p><w:r><w:t>Bạn có đồng ý ký hợp đồng này không?</w:t></w:r></w:p></w:body>',
        '</w:document>',
      ].join(''),
    });
    const literalRes = await parse('docx_to_pdf', literalQuestionDocx);
    expect(literalRes).toMatchObject({ ok: true, kind: 'docx_to_pdf', warnings: [] });

    const puaDocx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body><w:p><w:r><w:t>Mã đặc biệt: \uE001 OK</w:t></w:r></w:p></w:body>',
        '</w:document>',
      ].join(''),
    });
    const puaRes = await parse('docx_to_pdf', puaDocx);
    expect(puaRes).toMatchObject({
      ok: true,
      kind: 'docx_to_pdf',
      warnings: ['unsupported_glyphs_replaced'],
    });
    if (!puaRes.ok || puaRes.kind !== 'docx_to_pdf') throw new Error('expected ok');
    const inspected = await parse('pdf_inspect', Buffer.from(puaRes.pdfBase64, 'base64'));
    expect(inspected).toMatchObject({ ok: true, kind: 'pdf_inspect' });
    if (inspected.ok && inspected.kind === 'pdf_inspect') {
      expect(inspected.pages[0]?.text).toContain('Mã đặc biệt: ? OK');
    }
  });

  it('glues cross-run kinsoku closing and opening punctuation across style boundaries (#13320)', async () => {
    const drawn: Array<{ text: string; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      drawn.push({ text: raw, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      // Narrow first column (~60pt inner width) forces frequent wraps inside short styled runs.
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1300"/><w:gridCol w:w="8000"/></w:tblGrid>',
          '<w:tr><w:tc>',
          // Cross-run closing punctuation after bold text (e.g. <b>企业</b>。).
          '<w:p>',
          '<w:r><w:t>一二三</w:t></w:r>',
          '<w:r><w:rPr><w:b/></w:rPr><w:t>企业</w:t></w:r>',
          '<w:r><w:t>。</w:t></w:r>',
          '</w:p>',
          // Multiple cross-run closing punctuation marks and cross-run opener.
          '<w:p>',
          '<w:r><w:t>甲乙丙</w:t></w:r>',
          '<w:r><w:rPr><w:b/></w:rPr><w:t>丁戊</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>。</w:t></w:r>',
          '<w:r><w:t>，</w:t></w:r>',
          '</w:p>',
          '<w:p>',
          '<w:r><w:t>合同方甲</w:t></w:r>',
          '<w:r><w:rPr><w:b/></w:rPr><w:t>（</w:t></w:r>',
          '<w:r><w:t>企业）</w:t></w:r>',
          '</w:p>',
          '</w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });

      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const byLine = new Map<number, string>();
      for (const item of drawn) {
        const yKey = Math.round(item.y * 10);
        byLine.set(yKey, (byLine.get(yKey) ?? '') + item.text);
      }

      const noStart = new Set(['。', '，', '）']);
      const noEnd = new Set(['（']);
      // All 3 narrow-cell paragraphs must wrap onto at least 2 lines each.
      expect(byLine.size).toBeGreaterThanOrEqual(6);
      for (const lineText of byLine.values()) {
        const trimmed = lineText.trim();
        if (trimmed.length === 0) continue;
        const chars = Array.from(trimmed);
        expect(noStart.has(chars[0]!)).toBe(false);
        expect(noEnd.has(chars[chars.length - 1]!)).toBe(false);
      }
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('keeps ASCII opening punctuation (, [, { before CJK as no-line-end tokens without splitting Latin (#13320)', async () => {
    expect(tokenizeBreakableText('WeCom(企业)')).toEqual(['WeCom', '(企', '业)']);
    expect(tokenizeBreakableText('foo[中文]')).toEqual(['foo', '[中', '文]']);
    expect(tokenizeBreakableText('bar{日本語}')).toEqual(['bar', '{日', '本', '語}']);
    expect(tokenizeBreakableText('WeCom((企业))')).toEqual(['WeCom', '((企', '业))']);
    expect(tokenizeBreakableText('WeCom(（企业）)')).toEqual(['WeCom', '(（企', '业）)']);
    expect(tokenizeBreakableText('WeCom(', true)).toEqual(['WeCom', '(']);
    // Latin/non-CJK contexts stay intact.
    expect(tokenizeBreakableText('WeCom(abc)')).toEqual(['WeCom(abc)']);
    expect(tokenizeBreakableText('foo[0]')).toEqual(['foo[0]']);
    expect(tokenizeBreakableText('({{tag}})')).toEqual(['({{tag}})']);

    const drawnByY = new Map<number, string>();
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      const yKey = Math.round(options.y * 10);
      drawnByY.set(yKey, (drawnByY.get(yKey) ?? '') + raw);
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1300"/><w:gridCol w:w="8000"/></w:tblGrid>',
          '<w:tr><w:tc>',
          '<w:p><w:r><w:t>AWeCom(企业)</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>ABCDEF[中文]</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>EFGHIJ{日本語}</w:t></w:r></w:p>',
          // Cross-run ASCII opener before CJK.
          '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>AWeCom(</w:t></w:r><w:r><w:t>企业)</w:t></w:r></w:p>',
          '</w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const asciiOpens = new Set(['(', '[', '{']);
      // All 4 narrow-cell paragraphs must wrap onto at least 2 lines each.
      expect(drawnByY.size).toBeGreaterThanOrEqual(8);
      for (const lineText of drawnByY.values()) {
        const trimmed = lineText.trim();
        if (trimmed.length === 0) continue;
        const chars = Array.from(trimmed);
        expect(asciiOpens.has(chars[chars.length - 1]!)).toBe(false);
      }
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('preserves underlined fill-in whitespace blanks at line ends while trimming plain trailing spaces (#13320)', async () => {
    const drawnText: Array<{ text: string; x: number; y: number }> = [];
    const drawnLines: Array<{ start: { x: number; y: number }; end: { x: number; y: number } }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const origDrawLine = PDFPage.prototype.drawLine;

    const textSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      drawnText.push({ text: raw, x: options.x, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });
    const lineSpy = vi.spyOn(PDFPage.prototype, 'drawLine').mockImplementation(function (this: PDFPage, options) {
      drawnLines.push({ start: options.start, end: options.end });
      return origDrawLine.call(this, options);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          // Underlined blank preceded by plain space and followed by plain trailing spaces.
          '<w:p>',
          '<w:r><w:t xml:space="preserve">Name: </w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">            </w:t></w:r>',
          '<w:r><w:t xml:space="preserve">     </w:t></w:r>',
          '</w:p>',
          // Standalone underlined fill-in blank paragraph.
          '<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">                </w:t></w:r></w:p>',
          // Right-aligned label with plain trailing spaces stays aligned with clean label,
          // while a right-aligned underlined blank keeps its trailing blank width and shifts left.
          '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Sign</w:t></w:r></w:p>',
          '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t xml:space="preserve">Sign      </w:t></w:r></w:p>',
          '<w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>Sign</w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">            </w:t></w:r></w:p>',
          // Overflowing underlined blank inside a narrow table cell wraps across multiple lines.
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1300"/><w:gridCol w:w="8000"/></w:tblGrid>',
          `<w:tr><w:tc><w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">${' '.repeat(80)}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>`,
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      expect(drawnText.some((d) => d.text === '            ')).toBe(true);
      expect(drawnText.some((d) => d.text === '                ')).toBe(true);
      // Both standalone/inline underlined blanks, the right-aligned blank, and wrapped narrow-cell blank chunks draw underlines.
      expect(drawnLines.length).toBeGreaterThanOrEqual(5);
      expect(drawnLines[0]!.end.x - drawnLines[0]!.start.x).toBeGreaterThan(20);
      expect(drawnLines[1]!.end.x - drawnLines[1]!.start.x).toBeGreaterThan(30);

      const signRuns = drawnText.filter((d) => d.text === 'Sign');
      expect(signRuns).toHaveLength(3);
      expect(signRuns[1]!.x).toBeCloseTo(signRuns[0]!.x, 4);
      expect(signRuns[2]!.x).toBeLessThan(signRuns[0]!.x - 20);
    } finally {
      textSpy.mockRestore();
      lineSpy.mockRestore();
    }
  });

  it('treats explicit w:color val="auto" as a reset sentinel overriding colored styles and hyperlinks (#13320)', async () => {
    const drawnText: Array<{ text: string; color: { red?: number; green?: number; blue?: number } }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const textSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      drawnText.push({ text: raw, color: options.color as { red?: number; green?: number; blue?: number } });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      const docx = buildDocx({
        'word/styles.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:style w:type="paragraph" w:styleId="RedPara"><w:name w:val="RedPara"/><w:rPr><w:color w:val="FF0000"/></w:rPr></w:style>',
          '<w:style w:type="paragraph" w:styleId="AutoChild"><w:name w:val="AutoChild"/><w:basedOn w:val="RedPara"/><w:rPr><w:color w:val="auto"/></w:rPr></w:style>',
          '<w:style w:type="character" w:styleId="AutoChar"><w:name w:val="AutoChar"/><w:rPr><w:color w:val="auto"/></w:rPr></w:style>',
          '</w:styles>',
        ].join(''),
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
          '<w:body>',
          '<w:p><w:pPr><w:pStyle w:val="RedPara"/></w:pPr>',
          '  <w:r><w:t>INHERITED</w:t></w:r>',
          '  <w:r><w:rPr><w:color w:val="auto"/></w:rPr><w:t> RESET</w:t></w:r>',
          '  <w:r><w:rPr><w:color w:val="ZZZ"/></w:rPr><w:t> BADHEX</w:t></w:r>',
          '</w:p>',
          '<w:p><w:pPr><w:pStyle w:val="AutoChild"/></w:pPr><w:r><w:t>CHILD_AUTO</w:t></w:r></w:p>',
          '<w:p>',
          '  <w:hyperlink r:id="rId1"><w:r><w:t>LINK_BLUE</w:t></w:r></w:hyperlink>',
          '  <w:hyperlink r:id="rId2"><w:r><w:rPr><w:color w:val="auto"/></w:rPr><w:t> LINK_AUTO</w:t></w:r></w:hyperlink>',
          '</w:p>',
          '<w:p>',
          '  <w:hyperlink r:id="rId3"><w:r><w:rPr><w:rStyle w:val="AutoChar"/></w:rPr><w:t>LINK_STYLE_AUTO</w:t></w:r></w:hyperlink>',
          '</w:p>',
          '</w:body></w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const expectTextColor = (label: string) => {
        const match = drawnText.find((d) => d.text.trim() === label);
        expect(match).toBeDefined();
        expect(match!.color.red).toBeCloseTo(0.09, 2);
        expect(match!.color.green).toBeCloseTo(0.11, 2);
        expect(match!.color.blue).toBeCloseTo(0.14, 2);
      };

      const inheritedRed = drawnText.find((d) => d.text.trim() === 'INHERITED');
      expect(inheritedRed?.color.red).toBeCloseTo(1, 3);
      expect(inheritedRed?.color.green).toBeCloseTo(0, 3);
      expect(inheritedRed?.color.blue).toBeCloseTo(0, 3);

      // Invalid hex does not override style color; explicit 'auto' resets to TEXT_COLOR.
      const badHex = drawnText.find((d) => d.text.trim() === 'BADHEX');
      expect(badHex?.color.red).toBeCloseTo(1, 3);
      expectTextColor('RESET');
      expectTextColor('CHILD_AUTO');

      const linkBlue = drawnText.find((d) => d.text.trim() === 'LINK_BLUE');
      expect(linkBlue?.color.red).toBeCloseTo(0x05 / 255, 3);
      expect(linkBlue?.color.green).toBeCloseTo(0x63 / 255, 3);
      expect(linkBlue?.color.blue).toBeCloseTo(0xc1 / 255, 3);

      expectTextColor('LINK_AUTO');
      expectTextColor('LINK_STYLE_AUTO');
    } finally {
      textSpy.mockRestore();
    }
  });

  it('pre-sanitizes large CJK paragraphs once before per-token width measurement (#13320)', async () => {
    const sanitizeSpy = vi.spyOn(PdfFontContext.prototype, 'sanitize');
    const measureSpy = vi.spyOn(PdfFontContext.prototype, 'measureWidth');
    try {
      const unit = '本公函用于确认企业微信账号主体身份及授权管理员信息。';
      const largeParagraph = unit.repeat(100); // ~2,600 CJK chars.
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          `<w:body><w:p><w:r><w:t>${largeParagraph}</w:t></w:r></w:p></w:body>`,
          '</w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);
      expect(res.pageCount).toBeGreaterThanOrEqual(2);
      // Zero per-token async measureWidth calls during layout.
      expect(measureSpy).toHaveBeenCalledTimes(0);
      // sanitize runs once for the paragraph plus once per merged output line span (~60 lines), never per character (~2,600).
      expect(sanitizeSpy.mock.calls.length).toBeLessThan(150);

      sanitizeSpy.mockClear();
      measureSpy.mockClear();
      const pdfDoc = await PDFDocument.create();
      const fonts = await PdfFontContext.create(pdfDoc);
      const wrapped = await fonts.wrapLines(unit.repeat(20), 'regular', 11, 200);
      expect(wrapped.length).toBeGreaterThan(5);
      expect(measureSpy).toHaveBeenCalledTimes(0);
      expect(sanitizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      sanitizeSpy.mockRestore();
      measureSpy.mockRestore();
    }
  });

  it('re-sanitizes cross-run styled {{...}} tags containing CJK under the unified opening weight (#13320)', async () => {
    const embedSpy = vi.spyOn(PDFDocument.prototype, 'embedFont');
    const measureSanitizedSpy = vi.spyOn(PdfFontContext.prototype, 'measureSanitizedWidth');
    const origSanitize = PdfFontContext.prototype.sanitize;
    const tagWeights: Array<{ text: string; weight: string }> = [];
    const sanitizeSpy = vi.spyOn(PdfFontContext.prototype, 'sanitize').mockImplementation(async function (
      this: PdfFontContext,
      raw,
      weight,
      preserveNewlines,
    ) {
      if (raw.includes('dropdown')) {
        tagWeights.push({ text: raw, weight });
      }
      return origSanitize.call(this, raw, weight, preserveNewlines);
    });

    try {
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body><w:p>',
          '<w:r><w:rPr><w:b/></w:rPr><w:t>{{dropdown, r1, </w:t></w:r>',
          '<w:r><w:t>企业|个人}}</w:t></w:r>',
          '</w:p></w:body></w:document>',
        ].join(''),
      });
      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);
      // 6 Be Vietnam Pro subsets + regular cjk-sc (pre-sanitize of run 2) + bold cjk-sc (unified tag weight).
      expect(embedSpy).toHaveBeenCalledTimes(8);
      expect(tagWeights.some((entry) => entry.weight === 'bold' && entry.text.includes('企业|个人'))).toBe(true);
      expect(measureSanitizedSpy).toHaveBeenCalled();

      const inspected = await parse('pdf_inspect', Buffer.from(res.pdfBase64, 'base64'));
      expect(inspected).toMatchObject({ ok: true, kind: 'pdf_inspect' });
      if (inspected.ok && inspected.kind === 'pdf_inspect') {
        expect(inspected.detectedTags).toHaveLength(1);
        expect(inspected.detectedTags[0]?.options).toEqual(['企业', '个人']);
      }
    } finally {
      embedSpy.mockRestore();
      measureSanitizedSpy.mockRestore();
      sanitizeSpy.mockRestore();
    }
  });

  it('keeps Latin word fragments together across color and underline style boundaries unless the full word overflows (#13437)', async () => {
    const drawn: Array<{ text: string; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      if (raw !== 'OK') drawn.push({ text: raw, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      // First column width = 1400 twips = 70pt; inner width = 70 - 12 = 58pt.
      // Case A: "MM ABC" fits line 1 and "ABCDEF" fits line 2 (~45pt <= 58pt), so ABCDEF must move together.
      // Case B: "M ABCDE" fits line 1 while "ABCDEFGHIJ" (~75pt > 58pt) exceeds inner width, so it breaks cleanly without orphaning "M".
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1400"/><w:gridCol w:w="8265"/></w:tblGrid>',
          '<w:tr><w:tc>',
          '<w:p>',
          '<w:r><w:t xml:space="preserve">MM </w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>ABC</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>DEF</w:t></w:r>',
          '</w:p>',
          '<w:p>',
          '<w:r><w:t xml:space="preserve">M </w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>ABCDE</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>FGHIJ</w:t></w:r>',
          '</w:p>',
          '</w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });

      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const byY = new Map<number, string>();
      for (const item of drawn) {
        const yKey = Math.round(item.y * 10);
        byY.set(yKey, (byY.get(yKey) ?? '') + item.text);
      }
      const lines = Array.from(byY.entries())
        .sort((a, b) => b[0] - a[0])
        .map((entry) => entry[1].trim())
        .filter((line) => line.length > 0);

      expect(lines).toEqual(['MM', 'ABCDEF', 'M ABCDE', 'FGHIJ']);
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('does not glue CJK tokens ending in closing punctuation onto following Latin words (#13437)', async () => {
    const drawn: Array<{ text: string; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      if (raw !== 'OK') drawn.push({ text: raw, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      // Narrow column (1400 twips = 70pt; inner width = 58pt).
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1400"/><w:gridCol w:w="8265"/></w:tblGrid>',
          '<w:tr><w:tc>',
          // Early break case: comma after CJK stays with CJK, not carried with World.
          '<w:p><w:r><w:t>一二三业,World</w:t></w:r></w:p>',
          // Word still split case: 一业, must not inflate totalWordWidth of ABC+DEF.
          '<w:p>',
          '<w:r><w:t>一业,</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>ABC</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>DEF</w:t></w:r>',
          '</w:p>',
          // Punctuation at line start case: 3 runs (业 | , | ABC) must break after comma.
          '<w:p>',
          '<w:r><w:t>一二三业</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="0000FF"/></w:rPr><w:t>,</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>ABC</w:t></w:r>',
          '</w:p>',
          '</w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });

      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const byY = new Map<number, string>();
      for (const item of drawn) {
        const yKey = Math.round(item.y * 10);
        byY.set(yKey, (byY.get(yKey) ?? '') + item.text);
      }
      const lines = Array.from(byY.entries())
        .sort((a, b) => b[0] - a[0])
        .map((entry) => entry[1].trim())
        .filter((line) => line.length > 0);

      expect(lines).toEqual(['一二三业,', 'World', '一业,', 'ABCDEF', '一二三业,', 'ABC']);
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('carries separately styled full-width opening brackets along with a wrapped Latin word (#13437)', async () => {
    const drawn: Array<{ text: string; y: number }> = [];
    const origDrawText = PdfFontContext.prototype.drawText;
    const drawSpy = vi.spyOn(PdfFontContext.prototype, 'drawText').mockImplementation(async function (
      this: PdfFontContext,
      page,
      raw,
      options,
    ) {
      if (raw !== 'OK') drawn.push({ text: raw, y: options.y });
      return origDrawText.call(this, page, raw, options);
    });

    try {
      // First column = 1680 twips = 84pt; inner width = 84 - 12 = 72pt.
      // "MM《ABC" (~52.5pt) fits line 1, "MM《ABCDEF》" (~86pt) overflows, "《ABCDEF》" (~67pt) fits line 2.
      const docx = buildDocx({
        'word/document.xml': [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
          '<w:body>',
          '<w:tbl>',
          '<w:tblGrid><w:gridCol w:w="1680"/><w:gridCol w:w="7985"/></w:tblGrid>',
          '<w:tr><w:tc>',
          '<w:p>',
          '<w:r><w:t>MM</w:t></w:r>',
          '<w:r><w:rPr><w:b/></w:rPr><w:t>《</w:t></w:r>',
          '<w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>ABC</w:t></w:r>',
          '<w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>DEF》</w:t></w:r>',
          '</w:p>',
          '</w:tc><w:tc><w:p><w:r><w:t>OK</w:t></w:r></w:p></w:tc></w:tr>',
          '</w:tbl>',
          '</w:body></w:document>',
        ].join(''),
      });

      const res = await convertDocxToPdf(docx);
      expect(res.warnings).toEqual([]);

      const byY = new Map<number, string>();
      for (const item of drawn) {
        const yKey = Math.round(item.y * 10);
        byY.set(yKey, (byY.get(yKey) ?? '') + item.text);
      }
      const lines = Array.from(byY.entries())
        .sort((a, b) => b[0] - a[0])
        .map((entry) => entry[1].trim())
        .filter((line) => line.length > 0);

      expect(lines).toEqual(['MM', '《ABCDEF》']);
    } finally {
      drawSpy.mockRestore();
    }
  });

  it('loads the Korean subset for enclosed Hangul symbols regardless of preceding Hangul text (#13437)', async () => {
    for (const sample of ['㈜한국', '한국㈜', '㈜']) {
      const embedSpy = vi.spyOn(PDFDocument.prototype, 'embedFont');
      try {
        const docx = buildDocx({
          'word/document.xml': [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
            `<w:body><w:p><w:r><w:t>${sample}</w:t></w:r></w:p></w:body>`,
            '</w:document>',
          ].join(''),
        });
        const res = await convertDocxToPdf(docx);
        expect(res.warnings).toEqual([]);
        // 6 primary Be Vietnam Pro subsets + exactly 1 CJK subset (regular:cjk-kr), never cjk-sc/tc/jp first.
        expect(embedSpy).toHaveBeenCalledTimes(7);

        const inspected = await parse('pdf_inspect', Buffer.from(res.pdfBase64, 'base64'));
        expect(inspected).toMatchObject({ ok: true, kind: 'pdf_inspect' });
        if (inspected.ok && inspected.kind === 'pdf_inspect') {
          expect(inspected.pages[0]?.text).not.toContain('?');
          expect(inspected.pages[0]?.text).toContain('㈜');
          if (sample.includes('한국')) {
            expect(inspected.pages[0]?.text).toContain('한국');
          }
        }
      } finally {
        embedSpy.mockRestore();
      }
    }
  });
});
