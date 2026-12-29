// SPDX-License-Identifier: AGPL-3.0-only
// Attachment file names in outbound mail (#13793): ASCII-only headers that decode back to the name the sender attached.
import { describe, expect, it } from 'vitest';
import { buildOutboundRfc822, type OutboundRfc822Attachment } from '../src/index.ts';

function buildRaw(attachment: Partial<OutboundRfc822Attachment> & { filename: string }, bodyHtml?: string): string {
  return buildOutboundRfc822({
    from: { email: 'sales@example.com' },
    to: [{ email: 'client@example.com' }],
    subject: 'Files',
    bodyText: 'Hello',
    bodyHtml,
    rfcMessageId: '<files-1@example.com>',
    attachments: [{ contentType: 'application/pdf', content: Buffer.from('%PDF-1.7'), ...attachment }],
  }).rawRfc822;
}

/** Header lines of the file part, still folded. */
function filePartHeaders(raw: string): string[] {
  const part = raw.split(/\r\n--ludy-(?:mix|rel)-[0-9a-f]+\r\n/).find((p) => p.includes('Content-Disposition:'));
  return part!.slice(0, part!.indexOf('\r\n\r\n')).split('\r\n');
}

/** Name in `Content-Disposition`, read as RFC 2231 says: sections in order, joined, then percent-decoded. */
function dispositionName(raw: string): string {
  const header = filePartHeaders(raw).join('\n').replace(/\n /g, ' ').split('\n').find((l) => l.startsWith('Content-Disposition:'))!;
  const single = /; filename\*=UTF-8''([^;]*)$/.exec(header);
  if (single) return decodeURIComponent(single[1]!);
  const sections = [...header.matchAll(/; filename\*(\d+)\*=([^;]*)/g)];
  expect(sections.map((s) => Number(s[1]))).toEqual(sections.map((_, i) => i));
  // Each section decodes alone, so no character is split between two of them.
  return sections.map((s, i) => decodeURIComponent(i === 0 ? s[2]!.replace(/^UTF-8''/, '') : s[2]!)).join('');
}

/** Name in `Content-Type`, read as RFC 2047 encoded words. */
function contentTypeName(raw: string): string {
  const header = filePartHeaders(raw).join('\n').replace(/\n /g, ' ').split('\n').find((l) => l.startsWith('Content-Type:'))!;
  const quoted = /; name="([^"]*)"$/.exec(header)![1]!;
  return quoted
    .split(' ')
    .map((word) => Buffer.from(/^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word)![1]!, 'base64').toString('utf8'))
    .join('');
}

describe('outbound attachment file names (#13793)', () => {
  it.each([
    'Báo giá.pdf',
    'Hợp đồng nguyên tắc số 12/2026 (bản đã ký) - Công ty TNHH Thương mại Đại Phát.pdf',
    "50% off; it's 'new' * final=ý.pdf",
    '請求書 📎 tháng 12.pdf',
  ])('sends %s in ASCII headers that decode to the same name', (filename) => {
    const raw = buildRaw({ filename });
    expect(raw).toMatch(/^[\x20-\x7e\r\n]*$/);
    for (const line of filePartHeaders(raw)) expect(line.length).toBeLessThanOrEqual(78);
    expect(dispositionName(raw)).toBe(filename);
    expect(contentTypeName(raw)).toBe(filename);
  });

  it('encodes the name of a picture shown inside the email too', () => {
    const raw = buildRaw(
      { filename: 'Ảnh chụp.png', contentType: 'image/png', isInline: true, contentId: 'pic@example.com' },
      '<img src="cid:pic@example.com">',
    );
    expect(raw).toContain('multipart/related');
    expect(raw).toMatch(/^[\x20-\x7e\r\n]*$/);
    expect(raw).toContain('Content-Disposition: inline;');
    expect(raw).toContain('Content-ID: <pic@example.com>');
    expect(dispositionName(raw)).toBe('Ảnh chụp.png');
  });

  it('sends a decomposed name (macOS) composed', () => {
    const composed = 'Hóa đơn tháng 12.pdf';
    expect(composed.normalize('NFD')).not.toBe(composed);
    expect(dispositionName(buildRaw({ filename: composed.normalize('NFD') }))).toBe(composed);
  });

  it('keeps a plain ASCII name as it was', () => {
    expect(filePartHeaders(buildRaw({ filename: 'quote 12.pdf' })).slice(0, 2)).toEqual([
      'Content-Type: application/pdf; name="quote 12.pdf"',
      'Content-Disposition: attachment; filename="quote 12.pdf"',
    ]);
  });

  it('cuts a long name before its extension and never inside a character', () => {
    expect(dispositionName(buildRaw({ filename: `${'đ'.repeat(300)}.xlsx` }))).toBe(`${'đ'.repeat(195)}.xlsx`);
    expect(dispositionName(buildRaw({ filename: `a${'📎'.repeat(150)}.pdf` }))).toBe(`a${'📎'.repeat(97)}.pdf`);
    expect(buildRaw({ filename: `${'a'.repeat(300)}.pdf` })).toContain(`filename="${'a'.repeat(196)}.pdf"`);
  });

  it('never lets a name add a header or a parameter', () => {
    const hostile = 'giá"\r\nBcc: attacker@evil.test\r\nX: "; filename="x.exe';
    const raw = buildRaw({ filename: hostile });
    expect(raw).not.toMatch(/^(?:Bcc|X):/m);
    expect(raw).not.toContain('filename="x.exe');
    expect(dispositionName(raw)).toBe('giá___Bcc: attacker@evil.test__X: _; filename=_x.exe');
    expect(buildRaw({ filename: 'a"\r\nBcc: attacker@evil.test' })).toContain('filename="a___Bcc: attacker@evil.test"');
    // Half a surrogate pair is replaced, not thrown on.
    expect(dispositionName(buildRaw({ filename: 'x\ud83d.pdf' }))).toBe('x\ufffd.pdf');
  });
});
