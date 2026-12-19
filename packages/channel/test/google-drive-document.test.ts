// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  GOOGLE_DRIVE_DOCX_MIME,
  GOOGLE_DRIVE_GDOC_MIME,
  GOOGLE_DRIVE_PDF_MIME,
  GoogleDriveDocumentError,
  downloadGoogleDriveDocument,
} from '../src/google-drive-document.ts';
import type { Fetch } from '../src/oauth.ts';

const VALID_ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz_-0123456789';
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]);
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const OLE2_BYTES = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function makeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): Fetch {
  return async (input, init) => handler(input, init);
}

describe('downloadGoogleDriveDocument', () => {
  it('downloads a PDF via ?alt=media and validates %PDF- magic bytes', async () => {
    const calls: string[] = [];
    const fakeFetch = makeFetch((url) => {
      calls.push(url);
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'Hop dong lao dong.pdf', mimeType: GOOGLE_DRIVE_PDF_MIME, size: String(PDF_BYTES.byteLength) }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(PDF_BYTES, { status: 200, headers: { 'content-type': GOOGLE_DRIVE_PDF_MIME } });
    });

    const result = await downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: fakeFetch });
    expect(result.sourceKind).toBe('pdf');
    expect(result.filename).toBe('Hop dong lao dong.pdf');
    expect(result.mimeType).toBe(GOOGLE_DRIVE_PDF_MIME);
    expect(Array.from(result.bytes)).toEqual(Array.from(PDF_BYTES));
    expect(calls).toEqual([
      `https://www.googleapis.com/drive/v3/files/${VALID_ID}?fields=id,name,mimeType,size`,
      `https://www.googleapis.com/drive/v3/files/${VALID_ID}?alt=media`,
    ]);
  });

  it('downloads a DOCX via ?alt=media and validates ZIP magic bytes', async () => {
    const fakeFetch = makeFetch((url) => {
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'Mau hop dong', mimeType: GOOGLE_DRIVE_DOCX_MIME, size: String(ZIP_BYTES.byteLength) }), { status: 200 });
      }
      return new Response(ZIP_BYTES, { status: 200 });
    });

    const result = await downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: fakeFetch });
    expect(result.sourceKind).toBe('docx');
    expect(result.filename).toBe('Mau hop dong.docx');
    expect(result.mimeType).toBe(GOOGLE_DRIVE_DOCX_MIME);
  });

  it('exports a Google Doc to PDF via /export?mimeType=application%2Fpdf', async () => {
    const calls: string[] = [];
    const fakeFetch = makeFetch((url) => {
      calls.push(url);
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'Bien ban hop', mimeType: GOOGLE_DRIVE_GDOC_MIME }), { status: 200 });
      }
      return new Response(PDF_BYTES, { status: 200 });
    });

    const result = await downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: fakeFetch });
    expect(result.sourceKind).toBe('google_doc');
    expect(result.filename).toBe('Bien ban hop.pdf');
    expect(calls[1]).toBe(`https://www.googleapis.com/drive/v3/files/${VALID_ID}/export?mimeType=application%2Fpdf`);
  });

  it('rejects invalid file IDs before making any network call', async () => {
    let called = false;
    const fakeFetch = makeFetch(() => {
      called = true;
      return new Response('', { status: 500 });
    });
    for (const badId of ['short', '../etc/passwd', 'id?alt=media', 'a'.repeat(129), 'bad space id']) {
      await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: badId, fetch: fakeFetch })).rejects.toMatchObject({
        name: 'GoogleDriveDocumentError',
        code: 'invalid_file_id',
      });
    }
    expect(called).toBe(false);
  });

  it('rejects unsupported MIME types', async () => {
    const fakeFetch = makeFetch(() => new Response(JSON.stringify({ id: VALID_ID, name: 'sheet', mimeType: 'application/vnd.google-apps.spreadsheet' }), { status: 200 }));
    await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: fakeFetch })).rejects.toMatchObject({
      code: 'unsupported_type',
    });
  });

  it('rejects files exceeding declared size or streamed byte limit', async () => {
    const tooBigMeta = makeFetch(() =>
      new Response(JSON.stringify({ id: VALID_ID, name: 'big.pdf', mimeType: GOOGLE_DRIVE_PDF_MIME, size: String(26 * 1024 * 1024) }), { status: 200 }),
    );
    await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: tooBigMeta })).rejects.toMatchObject({
      code: 'too_large',
    });

    const tooBigStream = makeFetch((url) => {
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'gdoc', mimeType: GOOGLE_DRIVE_GDOC_MIME }), { status: 200 });
      }
      return new Response(new Uint8Array(64), { status: 200 });
    });
    await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: tooBigStream, maxPdfBytes: 32 })).rejects.toMatchObject({
      code: 'too_large',
    });
  });

  it('rejects invalid PDF magic bytes and OLE2 legacy Word files', async () => {
    const badPdf = makeFetch((url) => {
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'fake.pdf', mimeType: GOOGLE_DRIVE_PDF_MIME }), { status: 200 });
      }
      return new Response(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e]), { status: 200 });
    });
    await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: badPdf })).rejects.toMatchObject({
      code: 'invalid_file',
    });

    const ole2 = makeFetch((url) => {
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'legacy.docx', mimeType: GOOGLE_DRIVE_DOCX_MIME }), { status: 200 });
      }
      return new Response(OLE2_BYTES, { status: 200 });
    });
    await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: ole2 })).rejects.toMatchObject({
      code: 'ole2_unsupported',
    });
  });

  it('drops Authorization header on redirect to googleusercontent.com and blocks non-Google redirect hosts', async () => {
    const authHeaders: Array<string | null> = [];
    const redirectOk = makeFetch((url, init) => {
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get('authorization'));
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'doc.pdf', mimeType: GOOGLE_DRIVE_PDF_MIME }), { status: 200 });
      }
      if (url.startsWith('https://www.googleapis.com/')) {
        return new Response(null, { status: 302, headers: { location: 'https://doc-00-00-docs.googleusercontent.com/docs/securesc/abc' } });
      }
      return new Response(PDF_BYTES, { status: 200 });
    });

    const ok = await downloadGoogleDriveDocument({ accessToken: 'secret-token', fileId: VALID_ID, fetch: redirectOk });
    expect(ok.filename).toBe('doc.pdf');
    expect(authHeaders).toEqual(['Bearer secret-token', 'Bearer secret-token', null]);

    const redirectEvil = makeFetch((url) => {
      if (url.includes('fields=')) {
        return new Response(JSON.stringify({ id: VALID_ID, name: 'doc.pdf', mimeType: GOOGLE_DRIVE_PDF_MIME }), { status: 200 });
      }
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal.pdf' } });
    });
    await expect(downloadGoogleDriveDocument({ accessToken: 'secret-token', fileId: VALID_ID, fetch: redirectEvil })).rejects.toBeInstanceOf(
      GoogleDriveDocumentError,
    );
  });

  it('maps 401/403 to connection_expired, 404 to not_found, and 503 to platform_unavailable', async () => {
    for (const [status, code] of [
      [401, 'connection_expired'],
      [403, 'connection_expired'],
      [404, 'not_found'],
      [503, 'platform_unavailable'],
    ] as const) {
      const fakeFetch = makeFetch(() => new Response('upstream body', { status }));
      await expect(downloadGoogleDriveDocument({ accessToken: 'tok-1', fileId: VALID_ID, fetch: fakeFetch })).rejects.toMatchObject({
        code,
      });
    }
  });
});
