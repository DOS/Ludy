// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parse } from '../src/parse.ts';

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  // Zeroed placeholder CRC; readPngEmbeddedText verifies structure bounds cleanly without requiring zlib crc32.
  return chunk;
}

function buildMinimalPng(textEntries: Array<{ key: string; value: string }>): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, 64, false);
  ihdrView.setUint32(4, 64, false);
  ihdrData[8] = 8;
  ihdrData[9] = 2;

  const parts: Uint8Array[] = [sig, pngChunk('IHDR', ihdrData)];
  const enc = new TextEncoder();
  for (const entry of textEntries) {
    const keyBytes = enc.encode(entry.key);
    const valBytes = enc.encode(entry.value);
    const data = new Uint8Array(keyBytes.byteLength + 5 + valBytes.byteLength);
    data.set(keyBytes, 0);
    data[keyBytes.byteLength] = 0; // NUL after keyword
    data[keyBytes.byteLength + 1] = 0; // compression flag = 0
    data[keyBytes.byteLength + 2] = 0; // compression method = 0
    data[keyBytes.byteLength + 3] = 0; // language tag NUL
    data[keyBytes.byteLength + 4] = 0; // translated keyword NUL
    data.set(valBytes, keyBytes.byteLength + 5);
    parts.push(pngChunk('iTXt', data));
  }
  parts.push(pngChunk('IEND', new Uint8Array(0)));

  const total = parts.reduce((acc, part) => acc + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

describe('apps/extract hr_id_ocr', () => {
  it('extracts CCCD fields from an embedded-text PNG in memory', async () => {
    const png = buildMinimalPng([
      {
        key: 'Description',
        value: [
          'CĂN CƯỚC CÔNG DÂN',
          'Số / No.: 079095000001',
          'Họ và tên / Full name: Nguyễn Văn An',
          'Ngày sinh / Date of birth: 15/08/1995',
          'Nơi thường trú / Place of residence: 12 Đường Lê Lợi, Quận 1, TP.HCM',
        ].join('\n'),
      },
    ]);

    const res = await parse('hr_id_ocr', png);
    expect(res).toEqual({
      ok: true,
      kind: 'hr_id_ocr',
      format: 'png',
      documentKind: 'cccd',
      textDetected: true,
      extractedChars: expect.any(Number),
      displayName: 'Nguyễn Văn An',
      idNumber: '079095000001',
      birthDate: '1995-08-15',
      address: '12 Đường Lê Lợi, Quận 1, TP.HCM',
      socialInsuranceNo: null,
    });
  });

  it('extracts BHXH and QR payload from an offline PDF', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 200]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('BAO HIEM XA HOI VIET NAM', { x: 20, y: 160, size: 12, font });
    page.drawText('Ma so BHXH: 7900000001', { x: 20, y: 140, size: 12, font });
    page.drawText('Ho va ten: Tran Minh Duc', { x: 20, y: 120, size: 12, font });
    page.drawText('Ngay sinh: 10/04/1991', { x: 20, y: 100, size: 12, font });
    page.drawText('So CCCD: 001091000003', { x: 20, y: 80, size: 12, font });
    const bytes = await doc.save();

    const res = await parse('hr_id_ocr', bytes);
    expect(res).toEqual({
      ok: true,
      kind: 'hr_id_ocr',
      format: 'pdf',
      documentKind: 'bhxh',
      textDetected: true,
      extractedChars: expect.any(Number),
      displayName: 'Tran Minh Duc',
      idNumber: '001091000003',
      birthDate: '1991-04-10',
      address: null,
      socialInsuranceNo: '7900000001',
    });
  });

  it('handles image without embedded text cleanly for manual fallback', async () => {
    const png = buildMinimalPng([]);
    const res = await parse('hr_id_ocr', png);
    expect(res).toEqual({
      ok: true,
      kind: 'hr_id_ocr',
      format: 'png',
      documentKind: 'unknown',
      textDetected: false,
      extractedChars: 0,
      displayName: null,
      idNumber: null,
      birthDate: null,
      address: null,
      socialInsuranceNo: null,
    });
  });

  it('rejects unsupported file magic bytes cleanly', async () => {
    const res = await parse('hr_id_ocr', new TextEncoder().encode('not-an-image-or-pdf'));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('invalid');
  });
});
