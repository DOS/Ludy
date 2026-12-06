// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Slice 13a (#6721): repeating .docx table row expansion, dotted variable detection,
// signing-tag neutralization inside table cells, empty table handling, and row cap enforcement.
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import {
  DocxMergeToPdfInputError,
  encodeDocxMergeToPdfInput,
} from '@ludy/extract-contract';
import { convertDocxToPdf, mergeDocxToPdf } from '../src/docx-to-pdf.ts';
import { buildZip } from './zip-fixture.ts';

function buildQuoteDocx(): Uint8Array {
  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '<w:body>',
    '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>BÁO GIÁ DỊCH VỤ - {{customer_name}}</w:t></w:r></w:p>',
    '<w:tbl>',
    '  <w:tblGrid><w:gridCol w:w="900"/><w:gridCol w:w="3600"/><w:gridCol w:w="1200"/><w:gridCol w:w="1800"/><w:gridCol w:w="1800"/></w:tblGrid>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>STT</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Hạng mục</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>SL</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Đơn giá</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Thành tiền</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:t>{{#items}}{{items.no}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.description}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.qty}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.unit_price}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items.line_total}}{{/items}}</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '  <w:tr>',
    '    <w:tc><w:p><w:r><w:t>Tạm tính</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_subtotal}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>VAT</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:t>{{items_vat_amount}}</w:t></w:r></w:p></w:tc>',
    '    <w:tc><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>{{items_grand_total}}</w:t></w:r></w:p></w:tc>',
    '  </w:tr>',
    '</w:tbl>',
    '<w:p><w:r><w:t>Đại diện ký xác nhận: {{signature, r1}}</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join('');

  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    { name: 'word/document.xml', data: documentXml },
  ]);
}

describe('docx repeating table row expansion (#6721)', () => {
  it('detects dotted items.* variables during docx_to_pdf and expands multiple rows during docx_merge_to_pdf', async () => {
    const docx = buildQuoteDocx();
    const converted = await convertDocxToPdf(docx);
    expect(converted.ok).toBe(true);
    expect(converted.detectedVariables).toEqual(
      expect.arrayContaining([
        'customer_name',
        'items.no',
        'items.description',
        'items.qty',
        'items.unit_price',
        'items.line_total',
        'items_subtotal',
        'items_vat_amount',
        'items_grand_total',
      ]),
    );

    const payload = encodeDocxMergeToPdfInput({
      docxBase64: Buffer.from(docx).toString('base64'),
      variables: {
        customer_name: 'Công ty TNHH Bình Minh',
        items_subtotal: '20.000.000',
        items_vat_amount: '1.800.000',
        items_grand_total: '21.800.000',
      },
      tables: {
        items: [
          {
            no: '1',
            description: 'Gói kế toán doanh nghiệp',
            qty: '1',
            unit_price: '12.000.000',
            line_total: '12.960.000',
          },
          {
            no: '2',
            description: 'Triển khai chữ ký số {{signature, r1}}',
            qty: '2',
            unit_price: '4.000.000',
            line_total: '8.840.000',
          },
        ],
      },
    });

    const merged = await mergeDocxToPdf(payload);
    expect(merged.ok).toBe(true);
    expect(merged.pageCount).toBeGreaterThanOrEqual(1);

    const pdfBytes = Buffer.from(merged.pdfBase64, 'base64');
    const pdfDoc = await PDFDocument.load(pdfBytes);
    expect(pdfDoc.getPageCount()).toBe(merged.pageCount);

    const fullText = (merged.pages ?? []).map((p) => p.text).join('\n');
    expect(fullText).toContain('Công ty TNHH Bình Minh');
    expect(fullText).toContain('Gói kế toán doanh nghiệp');
    expect(fullText).toContain('12.960.000');
    expect(fullText).toContain('8.840.000');
    expect(fullText).toContain('21.800.000');
    expect(fullText).not.toContain('{{#items}}');
    expect(fullText).not.toContain('{{/items}}');
    expect(fullText).not.toContain('{{items.description}}');

    // Only the genuine template {{signature, r1}} tag should be detected; injected tag in cell was neutralized.
    expect(merged.detectedTags.filter((t) => t.fieldType === 'signature')).toHaveLength(1);
  });

  it('clears repeating placeholders cleanly when tables[tableKey] is empty', async () => {
    const docx = buildQuoteDocx();
    const payload = encodeDocxMergeToPdfInput({
      docxBase64: Buffer.from(docx).toString('base64'),
      variables: {
        customer_name: 'Khách hàng rỗng',
        items_subtotal: '0',
        items_vat_amount: '0',
        items_grand_total: '0',
      },
      tables: {
        items: [],
      },
    });

    const merged = await mergeDocxToPdf(payload);
    expect(merged.ok).toBe(true);
    const fullText = (merged.pages ?? []).map((p) => p.text).join('\n');
    expect(fullText).toContain('Khách hàng rỗng');
    expect(fullText).not.toContain('{{items.description}}');
    expect(fullText).not.toContain('{{#items}}');
  });

  it('rejects repeating tables exceeding 100 rows at the extract contract boundary', () => {
    const docx = buildQuoteDocx();
    const tooManyRows = Array.from({ length: 101 }, (_, idx) => ({
      no: String(idx + 1),
      description: `Row ${idx + 1}`,
    }));
    expect(() =>
      encodeDocxMergeToPdfInput({
        docxBase64: Buffer.from(docx).toString('base64'),
        variables: {},
        tables: { items: tooManyRows },
      }),
    ).toThrow(DocxMergeToPdfInputError);
  });
});
