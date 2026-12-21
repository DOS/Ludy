// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for save-file.ts (#11241): safe MIME allowlist, filename sanitization, DOM/timer leak cleanup, and base64 validation/size bounds.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_BASE64_DECODED_BYTES,
  MAX_DOWNLOAD_FILENAME_CODE_POINTS,
  bytesOfBase64,
  sanitizeDownloadFilename,
  sanitizeDownloadMimeType,
  saveBase64File,
} from '../src/lib/save-file.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('sanitizeDownloadMimeType', () => {
  it('preserves allowlisted non-scriptable export MIME types and optional utf-8 charset', () => {
    const allowed = [
      ['text/plain', 'text/plain'],
      ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'],
      ['TEXT/PLAIN; CHARSET="UTF-8"', 'text/plain; charset=utf-8'],
      ['application/x-subrip; charset=utf-8', 'application/x-subrip; charset=utf-8'],
      ['text/vtt; charset=utf-8', 'text/vtt; charset=utf-8'],
      ['text/csv; charset=utf-8', 'text/csv; charset=utf-8'],
      ['application/json', 'application/json'],
      ['application/pdf', 'application/pdf'],
      ['application/zip', 'application/zip'],
      ['application/octet-stream', 'application/octet-stream'],
      [
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ],
      [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ],
    ] as const;

    for (const [input, expected] of allowed) {
      expect(sanitizeDownloadMimeType(input)).toBe(expected);
    }
  });

  it('neutralizes active-content, unknown, non-string, and CR/LF-injected MIME types to application/octet-stream', () => {
    const dangerous: unknown[] = [
      'text/html',
      'text/html; charset=utf-8',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/javascript',
      'application/javascript',
      'text/xml',
      'text/plain\r\nX-Injected: evil',
      'text/plain\nSet-Cookie: a=1',
      'text/plain\u0000',
      'text/plain; charset=utf-7',
      'text/plain; foo=bar',
      'text/plain; charset=utf-8; extra=1',
      '',
      null,
      undefined,
      123,
    ];

    for (const input of dangerous) {
      expect(sanitizeDownloadMimeType(input)).toBe('application/octet-stream');
    }
  });
});

describe('sanitizeDownloadFilename', () => {
  it('normalizes Vietnamese diacritics to NFC and preserves clean filenames', () => {
    expect(sanitizeDownloadFilename('Bản ghi - Họp - 2026-11-15.srt')).toBe('Bản ghi - Họp - 2026-11-15.srt');
    expect(sanitizeDownloadFilename('Ba\u0309n ghi Ho\u0323p.txt')).toBe('Bản ghi Họp.txt');
  });

  it('strips path traversal, separators, BiDi RLO spoofing, controls, lone surrogates, and Windows-illegal chars', () => {
    expect(sanitizeDownloadFilename('../../etc/passwd')).toBe('etcpasswd');
    expect(sanitizeDownloadFilename('..\\..\\secret.txt')).toBe('secret.txt');
    expect(sanitizeDownloadFilename('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(sanitizeDownloadFilename('report\u0000\u0007\u200B\uDC00\uD800.pdf')).toBe('report.pdf');
    expect(sanitizeDownloadFilename('a\uD800b\uDC00c.txt')).toBe('abc.txt');
    expect(sanitizeDownloadFilename('a<b>c:d"e|f?g*h.xlsx')).toBe('abcdefgh.xlsx');
    expect(sanitizeDownloadFilename('foo....bar.csv')).toBe('foo.bar.csv');
    expect(sanitizeDownloadFilename('a./.b.txt')).toBe('a.b.txt');
  });

  it('neutralizes Windows reserved device names regardless of case, extension, or invisible characters', () => {
    for (const reserved of ['CON', 'prn.txt', 'Aux.tar.gz', 'NUL', 'COM1.docx', 'com9', 'LPT1.xlsx', 'lpt9.pdf', 'C\u200BON.txt']) {
      const sanitized = sanitizeDownloadFilename(reserved);
      expect(sanitized.startsWith('_')).toBe(true);
    }
  });

  it('caps code-point length while preserving extension and surrogate pairs, and falls back to download when empty', () => {
    const longName = `${'a'.repeat(300)}.xlsx`;
    const capped = sanitizeDownloadFilename(longName);
    expect(capped.endsWith('.xlsx')).toBe(true);
    expect(Array.from(capped).length).toBeLessThanOrEqual(MAX_DOWNLOAD_FILENAME_CODE_POINTS);

    const emojiName = `${'😀'.repeat(220)}.pdf`;
    const cappedEmoji = sanitizeDownloadFilename(emojiName);
    expect(cappedEmoji.endsWith('.pdf')).toBe(true);
    expect(Array.from(cappedEmoji).length).toBeLessThanOrEqual(MAX_DOWNLOAD_FILENAME_CODE_POINTS);
    expect(/\p{Cs}/u.test(cappedEmoji)).toBe(false);

    for (const empty of ['', '   ', '...', '../../../', '<>:"|?*', '\u202E\u0000', null, undefined, 42]) {
      expect(sanitizeDownloadFilename(empty)).toBe('download');
    }
  });
});

describe('bytesOfBase64', () => {
  it('decodes valid base64 including ASCII whitespace and empty string', () => {
    const encoded = Buffer.from('Xin chào Ludy\n', 'utf8').toString('base64');
    const spaced = ` ${encoded.slice(0, 4)}\r\n${encoded.slice(4)}\t `;
    expect(new TextDecoder().decode(bytesOfBase64(spaced))).toBe('Xin chào Ludy\n');
    expect(bytesOfBase64('').length).toBe(0);
    expect(bytesOfBase64('   \r\n ').length).toBe(0);
  });

  it('throws RangeError on non-string, malformed, or oversized base64 payloads', () => {
    expect(() => bytesOfBase64(null as unknown as string)).toThrow(RangeError);
    expect(() => bytesOfBase64(123 as unknown as string)).toThrow(RangeError);
    expect(() => bytesOfBase64('not!valid@base64')).toThrow(RangeError);
    expect(() => bytesOfBase64('A')).toThrow(RangeError);
    expect(() => bytesOfBase64('A=AA')).toThrow(RangeError);
    expect(() => bytesOfBase64('==')).toThrow(RangeError);

    // 100 MiB decoded cap + 4 chars exceeds MAX_BASE64_DECODED_BYTES without calling atob
    const overCapEncodedChars = Math.ceil(MAX_BASE64_DECODED_BYTES / 3) * 4 + 4;
    const oversized = 'A'.repeat(overCapEncodedChars);
    expect(() => bytesOfBase64(oversized)).toThrow(RangeError);
  });
});

describe('saveBase64File', () => {
  it('neutralizes hostile MIME/filename, sets rel and display:none when style exists, and revokes Blob URL on timer', () => {
    vi.useFakeTimers();
    const created: Blob[] = [];
    const revoked: string[] = [];
    const link = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      clicked: false,
      removed: false,
      click() {
        this.clicked = true;
      },
      remove() {
        this.removed = true;
      },
    };
    const appended: unknown[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: (blob: Blob) => {
        created.push(blob);
        return 'blob:safe';
      },
      revokeObjectURL: (url: string) => revoked.push(url),
    });
    vi.stubGlobal('document', {
      createElement: () => link,
      body: { appendChild: (el: unknown) => appended.push(el) },
    });

    saveBase64File({
      filename: '../../CON\u202E.html',
      mimeType: 'text/html; charset=utf-8',
      contentBase64: Buffer.from('<script>alert(1)</script>', 'utf8').toString('base64'),
    });

    expect(created[0]?.type).toBe('application/octet-stream');
    expect(link.download).toBe('_CON.html');
    expect(link.rel).toBe('noopener noreferrer');
    expect(link.style.display).toBe('none');
    expect(appended).toEqual([link]);
    expect(link.clicked).toBe(true);
    expect(link.removed).toBe(true);
    expect(revoked).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toEqual(['blob:safe']);
  });

  it('always removes the anchor when link.click() throws, and supports minimal stubs without style', () => {
    vi.useFakeTimers();
    let removed = false;
    const revoked: string[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:click-err',
      revokeObjectURL: (url: string) => revoked.push(url),
    });
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        download: '',
        click() {
          throw new Error('click blocked');
        },
        remove() {
          removed = true;
        },
      }),
      body: { appendChild() {} },
    });

    expect(() =>
      saveBase64File({
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('ok', 'utf8').toString('base64'),
      }),
    ).toThrow('click blocked');

    expect(removed).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(revoked).toEqual(['blob:click-err']);
  });

  it('does not crash when document, document.body, or URL.createObjectURL is missing', () => {
    const createObjectURL = vi.fn(() => 'blob:unused');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    vi.stubGlobal('document', { createElement: vi.fn(), body: null });

    expect(() =>
      saveBase64File({
        filename: 'report.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('hi', 'utf8').toString('base64'),
      }),
    ).not.toThrow();
    expect(createObjectURL).not.toHaveBeenCalled();

    vi.stubGlobal('document', undefined);
    expect(() =>
      saveBase64File({
        filename: 'report.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('hi', 'utf8').toString('base64'),
      }),
    ).not.toThrow();
  });

  it('revokes Blob URL immediately when setTimeout throws, and tolerates missing URL.revokeObjectURL', () => {
    const revoked: string[] = [];
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:timer-throw',
      revokeObjectURL: (url: string) => revoked.push(url),
    });
    vi.stubGlobal('document', {
      createElement: () => ({
        href: '',
        download: '',
        click() {},
        remove() {},
      }),
      body: { appendChild() {} },
    });
    vi.stubGlobal('setTimeout', () => {
      throw new Error('timer unavailable');
    });

    expect(() =>
      saveBase64File({
        filename: 'data.csv',
        mimeType: 'text/csv; charset=utf-8',
        contentBase64: Buffer.from('a,b\n', 'utf8').toString('base64'),
      }),
    ).not.toThrow();
    expect(revoked).toEqual(['blob:timer-throw']);

    // Missing URL.revokeObjectURL must not crash either
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:no-revoke' });
    expect(() =>
      saveBase64File({
        filename: 'data.csv',
        mimeType: 'text/csv',
        contentBase64: Buffer.from('a,b\n', 'utf8').toString('base64'),
      }),
    ).not.toThrow();
  });
});
