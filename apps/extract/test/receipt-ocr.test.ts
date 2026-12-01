// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { readHrReceiptOcrDocument } from '../src/receipt-ocr.ts';
import { createExtractApp } from '../src/server.ts';

function buildMinimalPdf(lines: readonly string[]): Uint8Array {
  const escaped = lines.map((line) => line.replace(/([()\\])/g, '\\$1'));
  const ops = escaped.map((line, i) => (i === 0 ? `(${line}) Tj` : `0 -18 Td (${line}) Tj`)).join(' ');
  const stream = `BT /F1 12 Tf 72 720 Td ${ops} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  return chunk;
}

function buildMinimalPng(text?: string): Uint8Array<ArrayBuffer> {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const view = new DataView(ihdrData.buffer);
  view.setUint32(0, 32, false);
  view.setUint32(4, 32, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  const parts: Uint8Array[] = [sig, pngChunk('IHDR', ihdrData)];
  if (text !== undefined) {
    const enc = new TextEncoder();
    const key = enc.encode('Description');
    const val = enc.encode(text);
    const itxt = new Uint8Array(key.byteLength + 5 + val.byteLength);
    itxt.set(key, 0);
    itxt.set(val, key.byteLength + 5);
    parts.push(pngChunk('iTXt', itxt));
  }
  parts.push(pngChunk('IEND', new Uint8Array(0)));
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

describe('sandboxed ludy-extract hr_receipt_ocr (#5420 Stage 8A)', () => {
  it('extracts structured receipt fields from embedded-text PDF and PNG in memory', async () => {
    const pdf = buildMinimalPdf([
      'Don vi ban hang: CONG TY TAXI MAI LINH',
      'So hoa don: ML778899',
      'Ngay: 2026-10-12',
      'Tong cong tien thanh toan: 245.000 VND',
    ]);
    const pdfRes = await readHrReceiptOcrDocument(pdf);
    expect(pdfRes.ok).toBe(true);
    expect(pdfRes.format).toBe('pdf');
    expect(pdfRes.textDetected).toBe(true);
    expect(pdfRes.category).toBe('transport');
    expect(pdfRes.invoiceNumber).toBe('ML778899');
    expect(pdfRes.expenseOn).toBe('2026-10-12');
    expect(pdfRes.amount).toBe('245000');

    const blankPng = buildMinimalPng();
    const blankRes = await readHrReceiptOcrDocument(blankPng);
    expect(blankRes.ok).toBe(true);
    expect(blankRes.format).toBe('png');
    expect(blankRes.textDetected).toBe(false);
    expect(blankRes.amount).toBeNull();
  });

  it('serves POST /extract?kind=hr_receipt_ocr and rejects invalid magic bytes with 422', async () => {
    const app = createExtractApp();
    const png = buildMinimalPng(
      'Nhà hàng Sen Tây Hồ\nSố HĐ: STH0091\nNgày 14/10/2026\nTổng thanh toán: 680.000 VND',
    );
    const okRes = await app.request('http://extract.local/extract?kind=hr_receipt_ocr', {
      method: 'POST',
      body: new Uint8Array(png),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      category: string;
      amount: string | null;
      expenseOn: string | null;
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.category).toBe('meal');
    expect(okBody.expenseOn).toBe('2026-10-14');
    expect(okBody.amount).toBe('680000');

    const badRes = await app.request('http://extract.local/extract?kind=hr_receipt_ocr', {
      method: 'POST',
      body: 'not-an-image-or-pdf',
    });
    expect(badRes.status).toBe(422);
  });
});
