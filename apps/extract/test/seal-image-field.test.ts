// SPDX-License-Identifier: AGPL-3.0-only
// Tests for eSign Wave 33C / Slice 98 (#9616) inline image field flattening inside PDF bounding box (<= 512 KB PNG).
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { encodePdfSealInput, type PdfSealInput } from '@ludy/extract-contract';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parse } from '../src/parse.ts';
import { runSandboxed } from '../src/sandbox.ts';

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makeSamplePhotoPng(width = 160, height = 90): Buffer {
  const magic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 4;
      raw[px] = (x * 3) & 0xff;
      raw[px + 1] = (y * 5) & 0xff;
      raw[px + 2] = 180;
      raw[px + 3] = 255;
    }
  }
  return Buffer.concat([
    magic,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function makeBasePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595.28, 841.89]);
  page.drawText('Bien ban ban giao kem anh chup hien truong', { x: 72, y: 760, size: 12, font });
  return Buffer.from(await doc.save());
}

describe('eSign Slice 98 inline image field pdf_seal flattening (#9616)', () => {
  it('flattens a validated PNG inline image field inside the normalized box and rejects SVG or >512 KB payloads', async () => {
    const pdfBytes = await makeBasePdf();
    const photoPng = makeSamplePhotoPng();

    const baseCert = {
      certificateCode: 'CS-9616-IMAG-0001',
      envelopeTitle: 'Bien ban ban giao co anh chup',
      sourceSha256: 'b1c2d3e4'.repeat(8),
      completedAtIso: '2026-12-17T10:00:00.000Z',
      eventChainTipHash: 'e0f1a2b3'.repeat(8),
      signers: [
        {
          name: 'Nguyen Van A',
          roleLabel: 'Ben nhan',
          maskedEmail: 'n***a@example.com',
          deliveryMode: 'link' as const,
          otpStatus: 'not_required' as const,
          signedAtIso: '2026-12-17T09:59:00.000Z',
          ipHashPrefix: '1122334455667788',
        },
      ],
    };

    const sealInput: PdfSealInput = {
      pdfBase64: pdfBytes.toString('base64'),
      fields: [
        {
          type: 'image',
          page: 1,
          xNorm: 0.1,
          yNorm: 0.2,
          wNorm: 0.3,
          hNorm: 0.2,
          imagePngBase64: photoPng.toString('base64'),
        },
      ],
      certificate: baseCert,
    };

    const sealed = await runSandboxed('pdf_seal', encodePdfSealInput(sealInput));
    expect(sealed.ok).toBe(true);
    if (!sealed.ok || sealed.kind !== 'pdf_seal') return;
    expect(sealed.pageCount).toBe(2);
    const outDoc = await PDFDocument.load(Buffer.from(sealed.sealedPdfBase64, 'base64'));
    expect(outDoc.getPageCount()).toBe(2);

    // Reject SVG/script masquerading as image field PNG.
    const svgInput: PdfSealInput = {
      ...sealInput,
      fields: [
        {
          type: 'image',
          page: 1,
          xNorm: 0.1,
          yNorm: 0.2,
          wNorm: 0.3,
          hNorm: 0.2,
          imagePngBase64: Buffer.from('<svg><script>alert(1)</script></svg>', 'utf8').toString('base64'),
        },
      ],
    };
    const rejectedSvg = await runSandboxed('pdf_seal', encodePdfSealInput(svgInput));
    expect(rejectedSvg.ok).toBe(false);

    // Reject > 512 KB payload on image field.
    const oversizedBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(524_400, 0x41),
    ]);
    const oversizedInput: PdfSealInput = {
      ...sealInput,
      fields: [
        {
          type: 'image',
          page: 1,
          xNorm: 0.1,
          yNorm: 0.2,
          wNorm: 0.3,
          hNorm: 0.2,
          imagePngBase64: oversizedBytes.toString('base64'),
        },
      ],
    };
    expect(() => encodePdfSealInput(oversizedInput)).toThrow(/Too big/);
    const rejectedOversized = await parse('pdf_seal', Buffer.from(JSON.stringify(oversizedInput), 'utf8'));
    expect(rejectedOversized.ok).toBe(false);
  });
});
