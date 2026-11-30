// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { isSafeLocalReceiptUri } from '../src/platform/media.ts';
import {
  MAX_RECEIPT_UPLOAD_BYTES,
  formatFileSize,
  normalizeAmountHint,
  normalizeCaptureNote,
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
  validateReceiptCapture,
} from '../src/screens/capture/validation.ts';

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const HTML_BYTES = new TextEncoder().encode('<html><script>alert(1)</script></html>');

describe('receipt capture validation', () => {
  it('sniffs supported receipt magic bytes and rejects unknown payloads', () => {
    expect(sniffReceiptBytes(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffReceiptBytes(PNG_BYTES)).toBe('image/png');
    expect(sniffReceiptBytes(WEBP_BYTES)).toBe('image/webp');
    expect(sniffReceiptBytes(PDF_BYTES)).toBe('application/pdf');
    expect(sniffReceiptBytes(HTML_BYTES)).toBeNull();
    expect(sniffReceiptBytes(new Uint8Array([0x00, 0x01]))).toBeNull();
  });

  it('normalizes MIME types and rejects unsupported types', () => {
    expect(normalizeReceiptMimeType('image/jpeg')).toBe('image/jpeg');
    expect(normalizeReceiptMimeType('IMAGE/JPG; charset=binary')).toBe('image/jpeg');
    expect(normalizeReceiptMimeType('image/png')).toBe('image/png');
    expect(normalizeReceiptMimeType('image/webp')).toBe('image/webp');
    expect(normalizeReceiptMimeType('application/pdf')).toBe('application/pdf');
    expect(normalizeReceiptMimeType('image/gif')).toBeNull();
    expect(normalizeReceiptMimeType('text/html')).toBeNull();
    expect(normalizeReceiptMimeType('video/mp4')).toBeNull();
  });

  it('accepts only safe local device URI schemes', () => {
    expect(isSafeLocalReceiptUri('file:///var/mobile/receipt.jpg')).toBe(true);
    expect(isSafeLocalReceiptUri('file:///var/mobile/my%20receipt.jpg')).toBe(true);
    expect(isSafeLocalReceiptUri('file://localhost/var/mobile/receipt.jpg')).toBe(true);
    expect(isSafeLocalReceiptUri('content://media/external/images/media/42')).toBe(true);
    expect(isSafeLocalReceiptUri('ph://ABC123')).toBe(true);
    expect(isSafeLocalReceiptUri('assets-library://asset/asset.JPG')).toBe(true);

    expect(isSafeLocalReceiptUri('file://evil.example/share/receipt.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/../etc/passwd')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/%2e%2e/secret.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/%2e./secret.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/.%2e/secret.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/a%2fb.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/a%5cb.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///var/mobile/%E0%A4%A.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('https://evil.example/receipt.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('http://127.0.0.1:8080/internal')).toBe(false);
    expect(isSafeLocalReceiptUri('javascript:alert(1)')).toBe(false);
    expect(isSafeLocalReceiptUri('file:///tmp/bad\nline.jpg')).toBe(false);
    expect(isSafeLocalReceiptUri('')).toBe(false);
  });

  it('sanitizes filenames and enforces matching extensions', () => {
    expect(sanitizeReceiptFilename('../../etc/passwd.exe', 'image/jpeg')).toBe('etc_passwd.jpg');
    expect(sanitizeReceiptFilename('hoa-don-tiep-khach.HEIC', 'image/png')).toBe('hoa-don-tiep-khach.png');
    expect(sanitizeReceiptFilename('   ', 'application/pdf')).toBe('chung-tu.pdf');
    expect(sanitizeReceiptFilename('bill\u0000name.webp', 'image/webp')).toBe('billname.webp');
  });

  it('normalizes optional notes and decimal-string amount hints without JS float math', () => {
    expect(normalizeCaptureNote('  Tiếp khách\ttrưa \n 30/11  ')).toBe('Tiếp khách trưa 30/11');
    expect(normalizeCaptureNote('   ')).toBeNull();

    expect(normalizeAmountHint('')).toEqual({ ok: true, value: null });
    expect(normalizeAmountHint('250000')).toEqual({ ok: true, value: '250000' });
    expect(normalizeAmountHint('250.000')).toEqual({ ok: true, value: '250000' });
    expect(normalizeAmountHint('1.250.000 ₫')).toEqual({ ok: true, value: '1250000' });
    expect(normalizeAmountHint('1,250,000')).toEqual({ ok: true, value: '1250000' });
    expect(normalizeAmountHint('125.50')).toEqual({ ok: true, value: '125.5' });
    expect(normalizeAmountHint('1.250,75')).toEqual({ ok: true, value: '1250.75' });
    expect(normalizeAmountHint('999999999999999')).toEqual({ ok: true, value: '999999999999999' });

    expect(normalizeAmountHint('0')).toEqual({ ok: false });
    expect(normalizeAmountHint('-50000')).toEqual({ ok: false });
    expect(normalizeAmountHint('abc')).toEqual({ ok: false });
    expect(normalizeAmountHint('12..34')).toEqual({ ok: false });
    expect(normalizeAmountHint('12.3456')).toEqual({ ok: false });
  });

  it('validates complete receipt captures and rejects invalid MIME, magic-byte mismatch, empty, oversize, and unsafe URI', () => {
    const valid = validateReceiptCapture({
      asset: {
        uri: 'file:///tmp/photo.jpg',
        bytes: JPEG_BYTES,
        filename: 'photo.jpg',
        mimeType: 'image/jpg',
        sizeBytes: JPEG_BYTES.byteLength,
      },
      note: 'Taxi sân bay',
      amountHint: '320.000',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.mimeType).toBe('image/jpeg');
      expect(valid.value.filename).toBe('photo.jpg');
      expect(valid.value.note).toBe('Taxi sân bay');
      expect(valid.value.amountHint).toBe('320000');
    }

    // Spoofed MIME: HTML bytes claiming to be image/jpeg
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'file:///tmp/fake.jpg',
          bytes: HTML_BYTES,
          filename: 'fake.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: HTML_BYTES.byteLength,
        },
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    // Oversize receipt (> 25 MB)
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'file:///tmp/huge.jpg',
          bytes: null,
          filename: 'huge.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: MAX_RECEIPT_UPLOAD_BYTES + 1,
        },
      }),
    ).toEqual({ ok: false, reason: 'too_large' });

    // Empty file
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'file:///tmp/empty.jpg',
          bytes: new Uint8Array(0),
          filename: 'empty.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 0,
        },
      }),
    ).toEqual({ ok: false, reason: 'empty' });

    // Invalid MIME without bytes
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'file:///tmp/anim.gif',
          bytes: null,
          filename: 'anim.gif',
          mimeType: 'image/gif',
          sizeBytes: 1024,
        },
      }),
    ).toEqual({ ok: false, reason: 'unsupported_type' });

    // Unsafe remote URI
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'https://attacker.example/ssrf.jpg',
          bytes: null,
          filename: 'ssrf.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 1024,
        },
      }),
    ).toEqual({ ok: false, reason: 'invalid_source' });

    // Invalid amount hint
    expect(
      validateReceiptCapture({
        asset: {
          uri: 'file:///tmp/ok.png',
          bytes: PNG_BYTES,
          filename: 'ok.png',
          mimeType: 'image/png',
          sizeBytes: PNG_BYTES.byteLength,
        },
        amountHint: '-100',
      }),
    ).toEqual({ ok: false, reason: 'invalid_amount' });
  });

  it('formats file sizes cleanly', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(3 * 1024 * 1024)).toBe('3.00 MB');
  });
});
